// Pump.fun 6H Paper Sprint (Dec 21) — launch-flow filter with wide exits.
//
// Idea: a fresh bonding curve is mostly noise, but the first slots carry a
// readable signal. A coin whose creator put real SOL in and has not sold,
// that several other wallets are already buying, with almost no selling
// yet and a moderate (not vertical) run-up, is the narrow slice worth a
// paper position. Everything else is skipped, permanently: one look per
// coin, one entry per coin, never a re-entry.
//
// Exits are deliberately wide. Curve fees (~1.25%) plus the fixed tx fee
// eat tight scalps, and a coin that is going to move usually overshoots a
// small take-profit while a small stop-loss triggers on ordinary churn.
// So: +24% take-profit, -18% stop-loss, a trailing stop once well ahead,
// instant exit if the creator sells, and a hard time stop so no position
// (and no guardrail round trip) is left dangling.
//
// Guardrail pacing: ranking needs a >=0.01 SOL round trip on >=20 coins.
// A 6h window is roughly 100k slots at the dev window's slot rate. If the
// run is well along and finished-plus-open round trips project short of
// the bar, the entry gates widen in two steps so breadth is secured
// before the window ends instead of discovered missing at the end.
//
// Deterministic: no clock, no environment, no randomness. All decisions
// come from the batch stream, so two executions match byte for byte.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- entry gates (level 0 = strict; pacing widens to 1, then 2) ----
const AGE_MIN_SLOTS = 1;
const AGE_MAX_SLOTS = 28;
const CREATOR_BUY_MIN = (LAMPORTS_PER_SOL * 30n) / 100n; // 0.30 SOL
const CREATOR_BUY_MAX = [
  LAMPORTS_PER_SOL * 2n, // strict: creator in for 0.3-2.0 SOL
  (LAMPORTS_PER_SOL * 25n) / 10n,
  LAMPORTS_PER_SOL * 5n,
];
const MIN_BUYERS = [7, 5, 2]; // distinct non-creator buyers, by pacing level
const MIN_TRADES = [8, 6, 4];
const MAX_SELL_SHARE_BPS = [2200, 3500, 6000]; // sell vol vs buy vol
const RESERVE_MIN = [350n, 250n, 120n]; // real SOL reserve, centi-SOL
const RESERVE_MAX = [2600n, 3500n, 6000n];
const RUNUP_MIN_BPS = [1800, 800, 0]; // price vs creation price
const RUNUP_MAX_BPS = [6000, 10000, 25000];

// ---- sizing and exits ----
const STAKE = [
  LAMPORTS_PER_SOL * 9n / 100n, // 0.09 SOL strict; reserve cap often binds first
  (LAMPORTS_PER_SOL * 6n) / 100n, // pacing entries are insurance: size down
  (LAMPORTS_PER_SOL * 3n) / 100n,
];
const MIN_BUY = (LAMPORTS_PER_SOL * 12n) / 1000n; // 0.012 SOL, clears the 0.01 guardrail
const SLIPPAGE_BPS = 900;
const TAKE_PROFIT_BPS = 2400; // +24% on after-fee sell value vs cost
const STOP_LOSS_BPS = -1800; // -18%: churn shakes out tighter stops
const TRAIL_ARM_BPS = 1500; // trailing stop arms at +15%, below take-profit
const TRAIL_GIVEBACK_BPS = 600; // ...and exits 6 points below the peak
const TIME_STOP_SLOTS = 80;
const FEE_BPS = 125n; // 95 protocol + 30 creator, for sell-value estimates

// ---- pacing ----
const WINDOW_SLOTS = 100_800; // ~6h at the dev window's slot rate
const ROUND_TRIP_TARGET = 20;

interface Watch {
  creator: string;
  bornSlot: number;
  startPriceNum: bigint; // virtual quote reserves at creation
  startPriceDen: bigint; // virtual token reserves at creation
  creatorBought: bigint;
  creatorSold: boolean;
  buyers: Set<string>;
  trades: number;
  buyVol: bigint;
  sellVol: bigint;
  decided: boolean; // bought, or written off for good
}

interface Held {
  entrySlot: number;
  peakBps: number; // best after-fee return seen, bps vs cost
  creator: string;
  selling: boolean;
}

const watch = new Map<string, Watch>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
let firstSlot = -1;
let finishedRoundTrips = 0;

function pacingLevel(state: BotState): number {
  if (firstSlot < 0) return 0;
  const elapsed = state.slot - firstSlot;
  if (elapsed < 25_000 || elapsed > WINDOW_SLOTS) return 0;
  const done = finishedRoundTrips + held.size;
  // Project the final count if the current pace holds.
  const projected = (done * WINDOW_SLOTS) / Math.max(elapsed, 1);
  if (elapsed > 50_000 && projected < ROUND_TRIP_TARGET + 4) return 2;
  if (projected < ROUND_TRIP_TARGET + 6) return 1;
  return 0;
}

/** After-fee SOL a full sell would roughly return at current reserves. */
function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq <= 0n || vt <= 0n) return 0n;
  // Constant-product gross out, less curve fees, less the tx fee.
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross - (gross * FEE_BPS) / 10_000n - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function returnBps(value: bigint, cost: bigint): number {
  if (cost <= 0n) return 0;
  return Number(((value - cost) * 10_000n) / cost);
}

function passesGates(state: BotState, mint: string, w: Watch, level: number): boolean {
  const age = state.slot - w.bornSlot;
  if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) return false;
  if (w.creatorSold) return false;
  if (w.creatorBought < CREATOR_BUY_MIN || w.creatorBought > CREATOR_BUY_MAX[level]) return false;
  if (w.buyers.size < MIN_BUYERS[level]) return false;
  if (w.trades < MIN_TRADES[level]) return false;
  if (w.buyVol <= 0n) return false;
  if (w.sellVol * 10_000n > w.buyVol * BigInt(MAX_SELL_SHARE_BPS[level])) return false;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return false;
  const reserveCenti = (curve.real_quote_reserves * 100n) / LAMPORTS_PER_SOL;
  if (reserveCenti < RESERVE_MIN[level] || reserveCenti > RESERVE_MAX[level]) return false;
  // Price now vs price at creation, in bps of run-up:
  // (vq/vt) / (startNum/startDen) - 1, cross-multiplied to stay in bigint.
  const num = curve.virtual_quote_reserves * w.startPriceDen * 10_000n;
  const den = curve.virtual_token_reserves * w.startPriceNum;
  if (den <= 0n) return false;
  const runupBps = Number(num / den) - 10_000;
  if (runupBps < RUNUP_MIN_BPS[level] || runupBps > RUNUP_MAX_BPS[level]) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into bookkeeping: a filled sell closes a round trip, a
    // filled buy starts the holding clock. Rejected/failed buys free the
    // coin only in the sense that we never retry it anyway.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (h) h.selling = false;
        }
        continue;
      }
      if (f.side === 'buy') {
        const w = watch.get(f.mint);
        held.set(f.mint, {
          entrySlot: f.slot,
          peakBps: -10_000,
          creator: w?.creator ?? '',
          selling: false,
        });
      } else if (held.delete(f.mint)) {
        finishedRoundTrips += 1;
      }
    }

    // Track launch flow for every newborn coin.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watch.set(e.mint, {
          creator: e.creator,
          bornSlot: e.slot,
          startPriceNum: BigInt(e.virtual_quote_reserves),
          startPriceDen: BigInt(e.virtual_token_reserves),
          creatorBought: 0n,
          creatorSold: false,
          buyers: new Set(),
          trades: 0,
          buyVol: 0n,
          sellVol: 0n,
          decided: everBought.has(e.mint),
        });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const w = watch.get(e.mint);
      if (w) {
        const amount = BigInt(e.quote_amount);
        w.trades += 1;
        if (e.is_buy) {
          w.buyVol += amount;
          if (e.user === w.creator) w.creatorBought += amount;
          else w.buyers.add(e.user);
        } else {
          w.sellVol += amount;
          if (e.user === w.creator) w.creatorSold = true;
        }
        if (!w.decided) touched.push(e.mint);
      }
      // Creator dumping a coin we hold: leave now, whatever the marks say.
      const h = held.get(e.mint);
      if (h && !e.is_buy && e.user === h.creator && !h.selling) {
        const pos = state.positions.get(e.mint);
        if (pos && orders.length < maxOrders) {
          orders.push({
            side: 'sell',
            mint: e.mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          h.selling = true;
        }
      }
    }

    // Exits on marks: take-profit, stop-loss, trailing stop, time stop.
    for (const [mint, h] of held) {
      if (h.selling || orders.length >= maxOrders) continue;
      const pos = state.positions.get(mint);
      if (!pos) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes it
      const bps = returnBps(sellValue(state, mint, pos.token_amount), pos.cost_lamports);
      if (bps > h.peakBps) h.peakBps = bps;
      const aged = batch.slot - h.entrySlot >= TIME_STOP_SLOTS;
      const trailing =
        h.peakBps >= TRAIL_ARM_BPS && bps <= h.peakBps - TRAIL_GIVEBACK_BPS;
      if (bps >= TAKE_PROFIT_BPS || bps <= STOP_LOSS_BPS || trailing || aged) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        h.selling = true;
      }
    }

    // Entries: only coins touched this batch can newly pass the gates.
    const level = pacingLevel(state);
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const seenNow = new Set<string>();
    for (const mint of touched) {
      if (orders.length >= maxOrders || room <= 0) break;
      if (seenNow.has(mint)) continue;
      seenNow.add(mint);
      const w = watch.get(mint);
      if (!w || w.decided || everBought.has(mint)) continue;
      if (batch.slot - w.bornSlot > AGE_MAX_SLOTS) {
        w.decided = true;
        continue;
      }
      if (!passesGates(state, mint, w, level)) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE[level] ? cap : STAKE[level];
      if (amount < MIN_BUY) continue; // reserve too thin yet; may thicken
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      w.decided = true;
      everBought.add(mint);
      free -= amount + tx;
      room -= 1;
    }

    // Prune stale watches so memory stays flat over a long window.
    if (batch.seq % 512 === 0) {
      for (const [mint, w] of watch) {
        if (batch.slot - w.bornSlot > AGE_MAX_SLOTS + 8 && !held.has(mint)) {
          watch.delete(mint);
        }
      }
    }

    return orders;
  },
});

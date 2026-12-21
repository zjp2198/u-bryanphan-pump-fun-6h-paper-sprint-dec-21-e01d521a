# Pump.fun 6H Paper Sprint (Dec 21) — launch-flow filter, sized-down pacing

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It buys only fresh curves whose
creator bought 0.3–2.0 SOL and has not sold, with at least 7 other distinct
buyers, sell volume at most 22% of buy volume, real SOL reserve 3.5–26 SOL,
and price up 18%–60% within 28 slots of birth. One entry per coin, 0.09 SOL
target stake. Exits: +24% take-profit, −18% stop-loss, trailing stop armed
at +15%, instant exit on creator sell, hard time stop. Entry gates widen
late in the window if needed to secure the 20-coin guardrail round trips.
Pure deterministic logic over the batch stream; no clock, no randomness.

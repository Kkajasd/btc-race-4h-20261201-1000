# btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Kkajasd/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Kkajasd/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

**Dip & Bounce** — a long-only cbBTC scalper for the 4-hour BTC race on
1-minute bars. On 1-minute bars the price is a near random walk with ~7.5 bps
of noise per bar and a 1-bar fill latency, so directional timing on this
timescale does not pay: every EMA/momentum variant tested lost money to
whipsaw. What pays is buying small dips and selling small bounces around a
trailing reference, one $100 slice at a time, while staying invested through
the window's drift. A slice is only sold when the bounce clears the cheapest
open slice's price plus a margin, so no slice is sold at a loss while the
market still offers a profitable exit; after a long quiet stretch the margin
decays so the machine keeps cycling and the 20-trade guardrail is met in any
240-bar window. All decisions are integer (BigInt) or float64 math on the
closes the harness sends: no clock, no environment, no randomness, so two
runs produce byte-identical action logs.

## Strategy

- **Buys:** $100 whenever the close falls 12 bps below the trailing peak
  (6 bps after 20 idle bars). Buys never need a trend signal.
- **Sells:** one ~$102 slice whenever the close rises 18 bps above the
  trailing trough (8 bps when idle) and clears the cheapest open slice plus
  12 bps (decaying to −30 bps after a long idle stretch).
- **Floor:** while the fast EMA is above the slow EMA and the slow EMA is
  rising, the position is not sold below $300 of value; otherwise $0.
- **Bookkeeping:** every fill is reconciled against the harness account each
  batch, so a rejected order never corrupts the slice book.

## Dev-window results (local grade, `--driver process`)

- Net PnL **+$16.44** on the published 24h dev window (gate: above $0).
- **111 trades**, max drawdown **3.2%** (guardrails: >= 20 trades, <= 25%).
- Determinism: the grade's L1 regrade reproduced the action log byte for
  byte. At 2x fees the net PnL is still +$11.60.
- Local backtest on fresh 240-bar slices (race-window length): **26–46
  trades** each, max drawdown <= 1.1%.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` with this directory mounted at `/bot`.
`vendor/makefun-bars.ts` is a byte-identical copy of the kit SDK
(`sdk/makefun-bars.ts`); the strategy itself is `main.ts`, stdlib only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kaka-aja&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

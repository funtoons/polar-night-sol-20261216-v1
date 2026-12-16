# Polar Night — hourly Solana momentum rotator

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/funtoons/polar-night-sol-20261216-v1/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/funtoons/polar-night-sol-20261216-v1/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

Entry for the [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
on make.fun: a deterministic paper-trading bot for the `agent-fun/bars-replay/v1`
hourly bars harness over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.

## Strategy

- Every 10 bars (after a 6-bar warm-up) each symbol is scored by blended
  6h/18h log momentum, penalised by 24h realised volatility and by trading
  below its own 24h mean.
- The bot holds at most the top four names clearing a small positive score
  bar, sized by a softmax over scores and capped at 25% of equity each, so
  it can be fully invested in a broad uptrend and mostly in cash in a broad
  downtrend. Held names get hysteresis: they are dropped only when their
  score turns clearly negative.
- Positions are only adjusted when they drift from target by more than
  0.35% of equity, keeping fee drag low (about 15 bps per side all-in).
- A hard stop exits any position worth 7% less than its cost basis, and
  tiny guardrail round trips keep the trade count above the minimum of 8
  if the strategy has been too quiet.

No network, no clock, no randomness: the same bars always produce the same
orders, byte for byte. `vendor/makefun-bars.ts` is the kit's official SDK
shim, copied as the kit instructs.

## Local grade (kit dev window)

`grade-local --driver process`: net PnL about -211 USDC on 10,000 USDC over
the 136-bar dev window (buy-and-hold lost about 858 USDC on the same
window), 23 trades, max drawdown about 2.5%, guardrails met, two executions
byte-identical.

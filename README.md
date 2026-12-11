# Pump.fun Paper Sprint: Momentum Rider

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Richat1801/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Richat1801/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-entry/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A deterministic paper-trading bot for the
[make.fun Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c):
six hours of pump.fun bonding-curve replay, ranked on net PnL.

## Strategy

Bonding curves mostly fade, but a minority spike hard first. The bot rides
that asymmetry instead of predicting which coin graduates:

- **Entry** — only coins with broad, buy-dominated flow: many distinct
  buyers, little sell volume, no single whale dominating, real SOL already
  in the curve, and a price rising but not yet vertical or rolling over.
- **Scale-in** — one batch's buy is capped at a small share of the real
  reserve, so a working position is topped up over later batches while flow
  keeps confirming; never averaging down, never chasing a spike.
- **Exit** — a take-profit ladder into strength, a trailing stop once a
  position has run, a hard stop, and stagnation/time exits, because holding
  a faded curve is where paper PnL goes to die.
- **Guardrails** — a mint is never re-entered after exit, so the
  distinct-coin count keeps climbing; entry filters relax late in the
  window if that count is short, and position sizing keeps drawdown bounded.

`main.ts` runs on Node 22 with no dependencies (the kit's wire shim is
vendored under `vendor/`). It reads no clock, no environment and no network,
and uses no randomness, so two runs over the same replay emit identical
orders.

# pump-fun-sharpe-sprint

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/savytech741/pump-fun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/savytech741/pump-fun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A two-sleeve paper-trading bot for pump.fun's 6-hour forward replay, built to maximise hourly Sharpe ratio: a fast-rider sleeve buys coins that reach 20 SOL of real reserves within 40 slots of creation (at most 20 distinct buyers) and rides them with a 20% trailing stop, a −15% hard stop and a 1200-slot time stop; a big-buy breakout sleeve buys ≥1 SOL prints on flat bases (1–20 SOL of real reserves) with a +15% take-profit, a −30% stop and a 600-slot time stop. Tiny stakes (0.05 / 0.02 SOL of 10 SOL capital), max 5 open positions, one buy per coin, fully deterministic — no clock, no randomness, no network.

Local dev grade (24h dev dataset, `makefun grade-local --driver process`): Sharpe −0.290, net PnL −0.247 SOL, win rate 39.9%, 218 round trips / 218 distinct mints, max drawdown 3.65%.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=5q4p9tz4&utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>

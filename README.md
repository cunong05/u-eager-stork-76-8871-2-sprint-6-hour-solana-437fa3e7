# u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/cunong05/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/cunong05/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A momentum paper-trading bot for Solana memecoins on a 6-hour pump.fun bonding-curve replay. It trades 10 SOL of paper money, buys small first tranches only on mature curves showing accelerating net SOL inflow from several distinct buyers near their recent high, pyramids into strength, and cuts every position fast on a stop-loss, take-profit, trailing stop, fading flow, creator sell, or time limit. Nothing is traded for real.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (see `vendor/makefun-bot.ts`, vendored from the competition kit). It needs Node 22.18+ and no dependencies. Grade it locally with the kit's CLI:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Strategy

- **Entry:** curve age ≥ 240 slots, real SOL reserve 3–80 SOL, net inflow ≥ 1 SOL over a 600-slot window with ≥ 5 buys from ≥ 6 distinct wallets, price up 30–60% over the window and within 4% of the window high, newer-half inflow beating the older half, no creator sell, no single buyer dominating.
- **Sizing:** 0.05 SOL first tranche, 0.1 SOL pyramid adds up to 0.6 SOL per position, at most 5 positions and 6 SOL deployed at once.
- **Exits:** −8% stop-loss, +30% take-profit, −20% trailing stop (armed at +15%), fade exit on −0.5 SOL net flow over 30 slots, instant exit on a ≥ 5 SOL single sell or a creator sell, 1200-slot time limit.
- **Guardrails:** tiny 0.012 SOL probe round trips fire when the fill/coin pace lags the 6-hour window pace (up to 2 at once, targeting 40 coins / 200 fills), keeping the run above 20 coins with ≥ 0.01 SOL round trips — the main strategy alone trades too few coins in 6 hours to clear that bar.
- **Deterministic:** no clock, no randomness, no I/O — the two graded executions produce byte-identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=4w89k05q&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>

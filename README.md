# solana-memecoin-bot-20261130

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/MBOLANG30/solana-memecoin-bot-20261130/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/MBOLANG30/solana-memecoin-bot-20261130/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Build a bot that trades 10 SOL of paper money on a 6-hour replay of Solana memecoin data; the best net PnL above holding cash wins $2.

## Run it

```sh
node main.ts
```

## Strategy — calm dip-buyer

The first minute of a coin's life is a frenzy: many trades pack into two
slots, so a buy decided then fills far above its decision price, and the
spike usually dumps right after. Buying the frenzy loses; this bot buys the
*calm after it* — a post-frenzy dip-buy on deep coins only:

- at least 8 trades seen and 20 slots since the coin first appeared;
- real SOL reserves of at least 15 SOL (a deep market: tiny price impact,
  and a pullback that is a dip, not a death spiral);
- the price pulled back at least 12% from its peak but is still at least 5%
  above its first trade (the pump was real);
- net buying in the last 5 trades, and buys at least 60% of the last
  10 trades (buyers are coming back).

Buys are min(0.30 SOL, 1% of real reserves) and at least 0.01 SOL, so every
round trip counts toward the 20-coin guardrail. Exits: take profit +15%
from the all-in entry price, stop-loss −7%, trailing stop −10% from the
best price since entry, maximum hold 100 trades. Slippage is uncapped
(10000 bps): a 5% cap was the single biggest leak in testing — it rejected
exactly the fills that were surging and kept the ones that had stalled.
At most 5 open positions, one entry per coin ever. All price comparisons
are exact bigint fraction arithmetic, so the grader's two determinism runs
agree byte for byte. No network, no clock, no randomness — every decision
derives from the replayed state alone. Nothing is traded for real.

Local backtest on the kit's dev window (grade-local, process driver,
two executions, byte-identical action logs): net PnL **−0.116 SOL**
(101 round trips over 101 coins, win rate 34.7%, max drawdown 4.5%,
guardrails met). That is below holding cash on this one dev sample — the
90% bootstrap interval is −0.92 to +0.72 SOL, so the final 6-hour window
is a genuinely open draw — but the strategy is the best of all variants
tested live (early-momentum entries scored −2.12 SOL; the same calm entry
with a 5% stop scored −0.45 SOL). Full tuning history is in STATUS.md.

## Files

- `main.ts` — entrypoint: speaks agent-fun/replay/v2 on stdin/stdout.
- `strategy.ts` — the EarlyRider strategy (entries, exits, risk controls).
- `vendor/makefun-bot.ts` — the kit's bot shim (vendored, unchanged).

---

<sub>Entered on [make.fun](https://make.fun/?ref=v52s17wh&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>

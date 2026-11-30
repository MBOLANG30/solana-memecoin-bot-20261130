// Solana memecoin paper-trading bot — entrypoint.
//
// Reads the replayed pump.fun market on stdin (agent-fun/replay/v2: hello,
// batch, done) and answers each batch with paper buy/sell orders on stdout.
// The strategy lives in strategy.ts (EarlyRider): a calm dip-buyer that
// skips the frantic first trades of a new coin and enters only once the
// frenzy settles — deep coins (real SOL reserves >= 15 SOL) that pulled
// back >= 12% from their peak while still >= 5% above their first trade,
// with buyers returning (net buys in the last 5 trades, buys >= 60% of the
// last 10). Exits: take profit +15% from the all-in entry price, stop-loss
// -7%, trailing stop -10% from the peak since entry, maximum hold
// 100 trades. Nothing is traded for real; all funds are the 10 SOL of paper
// capital the harness grants. No network, no clock, no randomness: every
// decision derives from the replayed state alone, so the grader's two runs
// produce identical action logs.
//
// Run: node main.ts  (Node 22.18+ runs this TypeScript as-is; no install)

import { runBot } from "./vendor/makefun-bot.ts";
import { EarlyRider } from "./strategy.ts";

const strategy = new EarlyRider();

await runBot({
  onHello(state) {
    strategy.onHello(state);
    console.error("[bot] hello: capital=" + state.hello.capital.lamports + " lamports");
  },
  onBatch(state, batch) {
    return strategy.decide(state, batch);
  },
  onDone(state, done) {
    strategy.onDone(state, done);
    console.error(
      "[bot] done: final equity=" + state.account.equity_lamports + " lamports, " +
      "cash=" + state.account.cash_lamports + " lamports",
    );
  },
});

// Calm dip-buyer for the pump.fun replay bot.
//
// Design (from first principles, tuned on the kit's dev window with a
// latency-aware simulator that reproduces the harness: 2-slot fills,
// 5%-slippage adverse selection, persistent self-impact):
//
//   - The first minute of a coin's life is a frenzy: many trades pack into
//     2 slots, so a buy decided then fills up to +37% above its decision
//     price, and the spike usually dumps right after. Buying the frenzy
//     loses; buying the *calm after it* wins.
//   - Entry is therefore a post-frenzy dip-buy on DEEP coins only: at least
//     8 trades seen and 20 slots since the coin first appeared, real SOL
//     reserves of at least 15 SOL (a deep market: tiny price impact and a
//     pullback that is a dip, not a death spiral), the price pulled back at
//     least 12% from its peak but still at least 5% above its first trade
//     (the pump was real), net buying in the last 5 trades, and buys at
//     least 60% of the last 10 trades (buyers are coming back).
//   - Size is min(0.30 SOL, 1% of real reserves) — the harness cap binds
//     first on deep coins — and at least 0.01 SOL so every round trip
//     counts toward the 20-coin guardrail.
//   - Exits do the work: take profit +15% from the all-in entry price,
//     stop-loss -7%, trailing stop -10% from the best price since entry,
//     maximum hold 100 trades. No position is held through the fade. (The
//     stop is wide on purpose: the entry price is all-in, fees included,
//     so a 5% stop is really ~3% of market price and whipsaws constantly.)
//   - Slippage is set to 10000 bps (effectively no cap): the 5% cap was
//     the single biggest leak — it rejected exactly the fills that were
//     surging (the good ones) and kept the ones that had stalled.
//   - At most 5 open positions (the harness cap), one entry per coin ever.
//
// All price comparisons are exact bigint fraction arithmetic (price =
// lamports per token unit), so the grader's two determinism runs agree byte
// for byte. No clock, no environment, no randomness is read anywhere.

import type {
  Batch,
  BotState,
  Done,
  Fill,
  OrderInput,
} from "./vendor/makefun-bot.ts";

export const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Target buy size; the harness cap (1% of real reserves) usually binds first. */
const TARGET_BUY_LAMPORTS = 300_000_000n; // 0.30 SOL
/** Minimum buy: the guardrail counts round trips of at least 0.01 SOL. */
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Entry needs real SOL reserves of at least this much (a deep market). */
const MIN_REAL_RESERVES_LAMPORTS = 15_000_000_000n; // 15 SOL
/** Entry needs at least this many trades seen on the coin. */
const MIN_TRADES = 8;
/** Entry needs at least this many slots since the coin first appeared. */
const MIN_AGE_SLOTS = 20;
/** Entry needs the price this far below its peak (a real pullback). */
const PULLBACK_BPS = 1200; // 12%
/** Entry needs the price still this far above its first trade. */
const MIN_UP_BPS = 500; // 5%
/** Entry needs buys to be at least this share of the last 10 trades. */
const MIN_BUY_SHARE_NUM = 6;
const MIN_BUY_SHARE_DEN = 10;
/** Take profit: sell when the price rises this far above the entry price. */
const TAKE_PROFIT_BPS = 1500; // 15%
/** Stop-loss: sell when the price falls this far below the entry price. */
const STOP_LOSS_BPS = 700; // 7%
/** Trailing stop: sell when the price falls this far below its peak since entry. */
const TRAIL_BPS = 1000; // 10%
/** Maximum hold, counted in trades seen on the coin since the buy filled. */
const MAX_HOLD_TRADES = 100;
/** No slippage cap: the 5% cap rejected the surging fills and kept the stalled ones. */
const MAX_SLIPPAGE_BPS = 10000;
/** Retries for one coin after a rejected/failed buy fill. */
const MAX_BUY_ATTEMPTS = 3;
/** How many recent trades of a coin the buy-flow check looks at. */
const FLOW_WINDOW = 10;

/** A price as an exact fraction: `num / den` lamports per token unit. */
interface Price {
  num: bigint;
  den: bigint;
}

/** Is price `a` at least `b` scaled up by `bps` basis points? (a >= b * (10000+bps)/10000) */
function priceAtLeastAbove(a: Price, b: Price, bps: number): boolean {
  const grow = BigInt(10_000 + bps);
  return a.num * b.den * 10_000n >= b.num * a.den * grow;
}

/** Is price `a` at most `b` scaled down by `bps` basis points? (a <= b * (10000-bps)/10000) */
function priceAtMostBelow(a: Price, b: Price, bps: number): boolean {
  const keep = BigInt(10_000 - bps);
  return a.num * b.den * 10_000n <= b.num * a.den * keep;
}

/** Is price `a` strictly above price `b`? */
function priceAbove(a: Price, b: Price): boolean {
  return a.num * b.den > b.num * a.den;
}

/** One recent trade, for the buy-flow check: signed SOL volume in lamports. */
interface FlowTrade {
  signedLamports: bigint;
  isBuy: boolean;
}

export class EarlyRider {
  /** Coins whose buy already filled: never enter the same coin twice. */
  private entered = new Set<string>();
  /** Coins with a buy currently in flight (sent, fill not seen yet). */
  private pendingBuys = new Set<string>();
  /** Coins with a sell currently in flight. */
  private pendingSells = new Set<string>();
  /** Failed/rejected buy fills per coin. */
  private buyAttempts = new Map<string, number>();
  /** All-in entry price per held coin (fill quote / fill tokens). */
  private entryPrice = new Map<string, Price>();
  /** Best price seen per held coin since entry. */
  private peakPrice = new Map<string, Price>();
  /** Trade count on the coin when its buy filled. */
  private entryTrades = new Map<string, number>();

  /** First trade price seen per coin. */
  private firstPrice = new Map<string, Price>();
  /** Slot the coin first appeared (its CreateEvent slot, else first-seen batch). */
  private firstSlot = new Map<string, number>();
  /** Highest trade price seen per coin. */
  private coinPeak = new Map<string, Price>();
  /** Recent trades per coin (at most FLOW_WINDOW), oldest first. */
  private flow = new Map<string, FlowTrade[]>();

  private maxPositions = 5;
  private txFeeLamports = 105_000n;
  private fillsSeen = 0;
  private buysSent = 0;
  private sellsSent = 0;

  onHello(state: BotState): void {
    this.maxPositions = state.hello.caps.max_open_positions;
    this.txFeeLamports =
      BigInt(state.hello.fees.base_fee_lamports) +
      BigInt(state.hello.fees.priority_fee_lamports);
  }

  decide(state: BotState, batch: Batch): OrderInput[] {
    this.applyFills(state, batch.fills);
    this.trackTrades(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let plannedSpend = 0n;

    // ---- exits first: free position slots and cash before entering ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (this.pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves <= 0n) continue;
      let entry = this.entryPrice.get(mint);
      const current: Price = {
        num: curve.virtual_quote_reserves,
        den: curve.virtual_token_reserves,
      };
      if (entry === undefined) {
        // A position whose fill carried no usable price: anchor exits at the
        // first price we see so the stops still protect it.
        entry = current;
        this.entryPrice.set(mint, entry);
        this.peakPrice.set(mint, entry);
        this.entryTrades.set(mint, curve.trades);
      }
      const peak = this.peakPrice.get(mint);
      if (peak === undefined || priceAbove(current, peak)) {
        this.peakPrice.set(mint, current);
      }
      const best = this.peakPrice.get(mint) as Price;
      const age = curve.trades - (this.entryTrades.get(mint) ?? curve.trades);
      const hitTake = priceAtLeastAbove(current, entry, TAKE_PROFIT_BPS);
      const hitStop = priceAtMostBelow(current, entry, STOP_LOSS_BPS);
      const hitTrail = priceAtMostBelow(current, best, TRAIL_BPS);
      const tooOld = age >= MAX_HOLD_TRADES;
      if (hitTake || hitStop || hitTrail || tooOld) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        this.pendingSells.add(mint);
        this.sellsSent += 1;
      }
    }

    // ---- entries: calm post-frenzy dip-buys on deep coins only ----
    const freeCash = state.freeCashLamports();
    // committedPositionCount already counts held positions plus buys still
    // in flight from earlier batches; only add this batch's own new buys.
    let committed = state.committedPositionCount();
    for (const event of batch.events) {
      if (orders.length >= maxOrders) break;
      if (event.event !== "TradeEvent") continue;
      const mint = event.mint;
      if (this.entered.has(mint)) continue;
      if (this.pendingBuys.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      if ((this.buyAttempts.get(mint) ?? 0) >= MAX_BUY_ATTEMPTS) continue;
      if (committed >= this.maxPositions) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.trades < MIN_TRADES) continue;
      const born = this.firstSlot.get(mint);
      if (born === undefined || batch.slot - born < MIN_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVES_LAMPORTS) continue;
      const first = this.firstPrice.get(mint);
      const peak = this.coinPeak.get(mint);
      if (first === undefined || peak === undefined) continue;
      if (curve.virtual_token_reserves <= 0n) continue;
      const current: Price = {
        num: curve.virtual_quote_reserves,
        den: curve.virtual_token_reserves,
      };
      // Pulled back from the peak, but still above where it started.
      if (!priceAtMostBelow(current, peak, PULLBACK_BPS)) continue;
      if (!priceAtLeastAbove(current, first, MIN_UP_BPS)) continue;
      // Buyers are coming back: net buying in the last 5 trades, and buys
      // at least 60% of the last 10 trades.
      const recent = this.flow.get(mint) ?? [];
      let netSigned = 0n;
      let buys = 0;
      const window = recent.slice(-FLOW_WINDOW);
      for (let i = 0; i < window.length; i++) {
        if (i >= window.length - 5) netSigned += window[i].signedLamports;
        if (window[i].isBuy) buys += 1;
      }
      if (netSigned <= 0n) continue;
      if (window.length === 0) continue;
      if (buys * MIN_BUY_SHARE_DEN < MIN_BUY_SHARE_NUM * window.length) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      let amount = TARGET_BUY_LAMPORTS < cap ? TARGET_BUY_LAMPORTS : cap;
      const affordable = freeCash - plannedSpend - this.txFeeLamports;
      if (amount > affordable) amount = affordable;
      if (amount < MIN_BUY_LAMPORTS) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      this.pendingBuys.add(mint);
      plannedSpend += amount + this.txFeeLamports;
      committed += 1;
      this.buysSent += 1;
    }
    return orders;
  }

  onDone(state: BotState, done: Done): void {
    const cash = BigInt(done.account.cash_lamports);
    const start = BigInt(state.hello.capital.lamports);
    const pnlSol = Number(cash - start) / Number(LAMPORTS_PER_SOL);
    console.error(
      `[early-rider] done: cash=${cash} pnl_sol=${pnlSol.toFixed(6)} ` +
        `positions=${done.account.positions.length} buys=${this.buysSent} ` +
        `sells=${this.sellsSent} fills=${this.fillsSeen}`,
    );
  }

  /** Fold this batch's trades into the per-coin tracking (first price, peak, flow). */
  private trackTrades(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === "CreateEvent") {
        if (!this.firstSlot.has(event.mint)) this.firstSlot.set(event.mint, event.slot);
        continue;
      }
      if (event.event !== "TradeEvent") continue;
      const mint = event.mint;
      if (!this.firstSlot.has(mint)) this.firstSlot.set(mint, batch.slot);
      const vt = BigInt(event.virtual_token_reserves);
      if (vt <= 0n) continue;
      const price: Price = {
        num: BigInt(event.virtual_quote_reserves),
        den: vt,
      };
      if (!this.firstPrice.has(mint)) this.firstPrice.set(mint, price);
      const peak = this.coinPeak.get(mint);
      if (peak === undefined || priceAbove(price, peak)) this.coinPeak.set(mint, price);
      const signed = event.is_buy ? BigInt(event.sol_amount) : -BigInt(event.sol_amount);
      const window = this.flow.get(mint) ?? [];
      window.push({ signedLamports: signed, isBuy: event.is_buy });
      if (window.length > FLOW_WINDOW) window.shift();
      this.flow.set(mint, window);
    }
  }

  private applyFills(state: BotState, fills: readonly Fill[]): void {
    for (const fill of fills) {
      this.fillsSeen += 1;
      const mint = fill.mint;
      if (fill.client_id.startsWith("_")) {
        // A harness close (complete / flatten / writeoff): drop local tracking.
        this.pendingBuys.delete(mint);
        this.pendingSells.delete(mint);
        this.entryPrice.delete(mint);
        this.peakPrice.delete(mint);
        this.entryTrades.delete(mint);
        continue;
      }
      if (fill.side === "buy") {
        this.pendingBuys.delete(mint);
        if (fill.status === "filled") {
          this.entered.add(mint);
          const quote = BigInt(fill.quote_lamports);
          const tokens = BigInt(fill.token_amount);
          if (tokens > 0n) {
            const entry: Price = { num: quote, den: tokens };
            this.entryPrice.set(mint, entry);
            this.peakPrice.set(mint, entry);
          }
          const curve = state.curves.get(mint);
          this.entryTrades.set(mint, curve === undefined ? 0 : curve.trades);
        } else {
          // Rejected or failed: count the attempt; a later batch may retry.
          this.buyAttempts.set(mint, (this.buyAttempts.get(mint) ?? 0) + 1);
        }
      } else {
        this.pendingSells.delete(mint);
        if (fill.status === "filled") {
          this.entryPrice.delete(mint);
          this.peakPrice.delete(mint);
          this.entryTrades.delete(mint);
        }
        // A rejected/failed sell just clears the pending flag; the exit
        // condition is re-evaluated on the next batch and retried.
      }
    }
  }
}

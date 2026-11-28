// Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins
//
// Two-sleeve, risk-managed paper bot for the 6-hour pump.fun forward replay.
// Ranking is by HOURLY Sharpe ratio, so the bot optimises for steady, small,
// low-variance gains spread across the whole window — not for one moonshot.
//
// What the dev window's own tape actually supports (measured, not guessed):
//   * Sleeve A — "fast rider". Coins that reach 20 SOL of real reserves
//     within 40 slots of creation, with at most 20 distinct buyers so far,
//     are the ones that complete most often (39-47% vs 3% overall). Buy
//     0.05 SOL once, ride with a 20% trailing stop, a -15% hard stop and a
//     1200-slot time stop. On the dev window this sleeve alone is the
//     least-bad directional variant (Sharpe about -0.15) — but it only finds
//     ~9 coins per 6 hours, below the 20-coin guardrail on its own.
//   * Sleeve B — "big-buy breakout". A buy of >= 1 SOL on a coin whose price
//     was flat over its last 10 trades (-5%..+5%), with 1-20 SOL of real
//     reserves, precedes a +11-21% mean move over the next 30 slots on the
//     dev tape. Buy 0.02 SOL once, take +15% net, stop at -30% net, time stop
//     600 slots. It fires ~42 times per 6 hours — the breadth sleeve that
//     clears the 20-coin guardrail — and at TP +15% / SL -30% it wins 44%
//     of its trips, the highest win rate of any variant tested.
//
// Why two sleeves: the replay pays for hourly Sharpe with net PnL above
// cash, and every directional variant loses a little on the dev window
// (2-slot fill latency + ~2.9% round-trip fees + a negative-drift tape).
// The honest optimum found is therefore: take the least-lossy entries,
// keep stakes tiny (0.02-0.05 SOL of 10 SOL capital), cap open risk at 5
// positions, never chase, never pyramid, never re-enter a coin, and let
// the breadth sleeve keep the bot guardrail-compliant while the rider
// sleeve carries the better Sharpe. No all-in bets, no moonshot sizing.
//
// Guardrails: every buy is >= 0.01 SOL (the round-trip floor); max 5 open
// positions (harness cap); no shorts, no leverage, no network, no clock,
// no randomness — fully deterministic from the batch stream.
//
// Run by the grader as `node main.ts` (Node 22 strips the types).
// The replay speaks agent-fun/replay/v2 over stdin/stdout: the SDK shim in
// vendor/ owns the wire (hello, batch, orders, slot, done); this file is only
// the strategy: what to buy, what to sell, and when.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning
// All sizes in SOL (converted to lamports); all ratios as fractions (0.15 = 15%).

// --- Sleeve A: fast rider ---
/** SOL spent on one rider position. */
const RIDER_STAKE_SOL = 0.05;
/** Enter when real SOL reserves first reach this (SOL). */
const RIDER_MIN_REAL_SOL = 20.0;
/** Enter only this soon after the CreateEvent (slots). */
const RIDER_MAX_AGE_SLOTS = 40;
/** Enter only with at most this many distinct buyers so far. */
const RIDER_MAX_BUYERS = 20;
/** Trailing stop: sell when the price falls this far below its high since entry. */
const RIDER_TRAIL = 0.2;
/** Hard stop: sell when net-of-fees value falls to cost * (1 - RIDER_HARD_STOP). */
const RIDER_HARD_STOP = 0.15;
/** Time stop: sell whatever is left after this many slots held. */
const RIDER_MAX_HOLD_SLOTS = 1200;

// --- Sleeve B: big-buy breakout ---
/** SOL spent on one breakout position. */
const BREAKOUT_STAKE_SOL = 0.02;
/** A single buy of at least this many SOL is the breakout signal. */
const BREAKOUT_MIN_BUY_SOL = 1.0;
/** Enter only with post-trade real SOL reserves in this band. */
const BREAKOUT_MIN_REAL_SOL = 1.0;
const BREAKOUT_MAX_REAL_SOL = 20.0;
/** Enter only this soon after the CreateEvent (slots). */
const BREAKOUT_MAX_AGE_SLOTS = 5000;
/** Price must have been flat over its last 10 trades: within this band either way. */
const BREAKOUT_FLAT_BAND = 0.05;
/** Take profit: sell when net-of-fees value reaches cost * (1 + BREAKOUT_TP). */
const BREAKOUT_TP = 0.15;
/** Stop loss: sell when net-of-fees value falls to cost * (1 - BREAKOUT_SL). */
const BREAKOUT_SL = 0.3;
/** Time stop: sell whatever is left after this many slots held. */
const BREAKOUT_MAX_HOLD_SLOTS = 600;

// --- shared ---
/** Slippage allowed on buys (bps): refuse a buy whose fill price ran away in the 2-slot latency. */
const BUY_SLIPPAGE_BPS = 1500;
/** Slippage allowed on sells (bps): wide open — a rejected sell bleeds worse than a bad fill. */
const SELL_SLIPPAGE_BPS = 10000;
/** Curve fee taken on a sell (protocol + creator fallback, 95 + 30 bps). */
const SELL_FEE_BPS = 125;
/** Round-trip floor: a buy smaller than this does not count toward the 20-coin guardrail. */
const MIN_ROUND_TRIP_SOL = 0.01;

const RIDER_STAKE_LAMPORTS = BigInt(Math.round(RIDER_STAKE_SOL * 1e9));
const BREAKOUT_STAKE_LAMPORTS = BigInt(Math.round(BREAKOUT_STAKE_SOL * 1e9));
const MIN_ROUND_TRIP_LAMPORTS = BigInt(Math.round(MIN_ROUND_TRIP_SOL * 1e9));

// ---------------------------------------------------------------- per-mint tape

type Sleeve = 'rider' | 'breakout';

interface MintTape {
  createdSlot: number | null;
  /** Distinct buyers so far (buy trades only); capped once it exceeds the rider limit. */
  buyers: Set<string>;
  buyersOverLimit: boolean;
  /** Last up-to-11 trade prices, oldest first (for the breakout flat test). */
  lastPrices: number[];
  /** True once a buy was sent for this mint (either sleeve): one buy per coin, ever. */
  decided: boolean;
  /** True once the coin has been ruled out for the rider (its first 20-SOL crossing failed a filter). */
  riderRuledOut: boolean;
}

interface OpenPosition {
  sleeve: Sleeve;
  /** Slot of the batch where the position first appeared in state.positions. */
  entrySlot: number;
  /** Highest price seen since entry (SOL per token); the rider trails from this. */
  highWater: number;
}

const tapes = new Map<Pubkey, MintTape>();
const openPositions = new Map<Pubkey, OpenPosition>();
/** Sleeve of each buy sent, so a filled position can be exited by its own rules. */
const sentSleeve = new Map<Pubkey, Sleeve>();

function tapeOf(mint: Pubkey): MintTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, buyers: new Set(), buyersOverLimit: false, lastPrices: [], decided: false, riderRuledOut: false };
    tapes.set(mint, t);
  }
  return t;
}

/** Marginal price in SOL per token from the curve's virtual reserves. */
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Net SOL a full sell of the position would realise (curve fee + one tx fee deducted). */
function netSellValue(state: BotState, mint: Pubkey): bigint {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (c === undefined || pos === undefined || c.virtual_token_reserves === 0n) return 0n;
  const gross = (pos.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves;
  const afterCurveFee = (gross * BigInt(10000 - SELL_FEE_BPS)) / 10000n;
  const net = afterCurveFee - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

/** True when net / cost reaches the given ratio (both in lamports, integer math). */
function netRatioAtLeast(net: bigint, cost: bigint, ratio10000: number): boolean {
  if (cost <= 0n) return false;
  return (net * 10000n) / cost >= BigInt(ratio10000);
}

// ---------------------------------------------------------------- the bot

let fillsSeen = 0;
let buysFilled = 0;
let sellsFilled = 0;
let riderBuys = 0;
let breakoutBuys = 0;

await runBot({
  onHello(state) {
    const { caps } = state.hello;
    console.error(
      `sharpe-two-sleeve hello: capital=${state.hello.capital.lamports} lamports ` +
        `max_open_positions=${caps.max_open_positions} ` +
        `max_order_bps_of_real_reserve=${caps.max_order_bps_of_real_reserve} ` +
        `max_orders_per_batch=${caps.max_orders_per_batch} ` +
        `latency_slots=${state.hello.latency_slots} ` +
        `rider_stake=${RIDER_STAKE_SOL} SOL breakout_stake=${BREAKOUT_STAKE_SOL} SOL`,
    );
  },

  onBatch(state, batch: Batch): OrderInput[] {
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const now = batch.slot;

    for (const f of batch.fills) {
      fillsSeen++;
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') buysFilled++;
      else sellsFilled++;
    }

    // Reconcile open positions with the harness account: a position that
    // appears is a new hold (note its sleeve from the buy we sent); one
    // that vanished without a pending buy is gone.
    for (const mint of state.positions.keys()) {
      if (openPositions.has(mint)) continue;
      openPositions.set(mint, {
        sleeve: sentSleeve.get(mint) ?? 'breakout',
        entrySlot: now,
        highWater: priceOf(state, mint),
      });
    }
    for (const mint of [...openPositions.keys()]) {
      if (!state.positions.has(mint) && !hasPendingBuy(state, mint)) openPositions.delete(mint);
    }

    // --- exits first: free slots and lock in results before opening anything new.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (hasPendingSell(state, mint)) continue;
      const open = openPositions.get(mint);
      if (open === undefined) continue;
      const cost = pos.cost_lamports + txFee;
      const net = netSellValue(state, mint);
      const price = priceOf(state, mint);
      if (price > 0 && price > open.highWater) open.highWater = price;
      let exit = false;
      if (open.sleeve === 'rider') {
        const trailed = price > 0 && open.highWater > 0 && price <= open.highWater * (1 - RIDER_TRAIL);
        const hardStop = !netRatioAtLeast(net, cost, Math.round((1 - RIDER_HARD_STOP) * 10000));
        const tooOld = now - open.entrySlot > RIDER_MAX_HOLD_SLOTS;
        exit = trailed || hardStop || tooOld;
      } else {
        const takeProfit = netRatioAtLeast(net, cost, Math.round((1 + BREAKOUT_TP) * 10000));
        const stopLoss = !netRatioAtLeast(net, cost, Math.round((1 - BREAKOUT_SL) * 10000));
        const tooOld = now - open.entrySlot > BREAKOUT_MAX_HOLD_SLOTS;
        exit = takeProfit || stopLoss || tooOld;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    // --- entries: fold this batch's events in chain order and evaluate each
    // trade as it lands, exactly like the tape simulators did.
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const tryBuy = (mint: Pubkey, tape: MintTape, sleeve: Sleeve, stakeLamports: bigint): void => {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) return;
      const cap = state.maxBuyLamports(mint);
      const stake = cap < stakeLamports ? cap : stakeLamports;
      if (stake < MIN_ROUND_TRIP_LAMPORTS || free < stake + txFee) return;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      tape.decided = true;
      sentSleeve.set(mint, sleeve);
      if (sleeve === 'rider') riderBuys++;
      else breakoutBuys++;
      free -= stake + txFee;
      slots -= 1;
    };

    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const t = tapeOf(e.mint);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        continue;
      }
      if (e.event === 'CompleteEvent') {
        // The curve is done; never buy it.
        t.decided = true;
        t.riderRuledOut = true;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      if (t.decided) continue;
      if (t.createdSlot === null) continue;
      const age = e.slot - t.createdSlot;
      if (e.is_buy && !t.buyersOverLimit) {
        t.buyers.add(e.user);
        if (t.buyers.size > RIDER_MAX_BUYERS) {
          t.buyersOverLimit = true;
          t.buyers.clear();
        }
      }
      const price = Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves);
      t.lastPrices.push(price);
      if (t.lastPrices.length > 11) t.lastPrices.shift();
      const realSol = Number(e.real_sol_reserves) / 1e9;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        t.decided = true;
        continue;
      }

      // Sleeve A: first trade at >= 20 SOL real reserves, young, few buyers.
      if (!t.riderRuledOut && realSol >= RIDER_MIN_REAL_SOL) {
        if (age <= RIDER_MAX_AGE_SLOTS && !t.buyersOverLimit && t.buyers.size <= RIDER_MAX_BUYERS) {
          tryBuy(e.mint, t, 'rider', RIDER_STAKE_LAMPORTS);
        }
        // The first 20-SOL crossing decides the rider for this coin, pass or fail.
        t.riderRuledOut = true;
        if (t.decided) continue;
      }

      // Sleeve B: a >= 1 SOL buy on a flat base, 1-20 SOL real reserves.
      // A flat-test failure leaves the coin open for a later big buy.
      if (!e.is_buy) continue;
      const buySol = Number(e.sol_amount) / 1e9;
      if (buySol < BREAKOUT_MIN_BUY_SOL) continue;
      if (realSol < BREAKOUT_MIN_REAL_SOL || realSol > BREAKOUT_MAX_REAL_SOL) continue;
      if (age > BREAKOUT_MAX_AGE_SLOTS) continue;
      if (t.lastPrices.length < 11) continue;
      const price10Ago = t.lastPrices[0]!;
      if (price10Ago <= 0) continue;
      const chg10 = price / price10Ago - 1;
      if (chg10 < -BREAKOUT_FLAT_BAND || chg10 > BREAKOUT_FLAT_BAND) continue;
      tryBuy(e.mint, t, 'breakout', BREAKOUT_STAKE_LAMPORTS);
    }

    return orders;
  },

  onDone(state, done) {
    const start = BigInt(state.hello.capital.lamports);
    const end = BigInt(done.account.cash_lamports);
    const pnl = end - start;
    console.error(
      `sharpe-two-sleeve done: batches=${state.seq + 1} fills=${fillsSeen} ` +
        `buys=${buysFilled} sells=${sellsFilled} rider_buys=${riderBuys} breakout_buys=${breakoutBuys} ` +
        `net_pnl_lamports=${pnl} (${Number(pnl) / 1e9} SOL) ` +
        `cash=${done.account.cash_lamports} open_positions=${done.account.positions.length}`,
    );
  },
});

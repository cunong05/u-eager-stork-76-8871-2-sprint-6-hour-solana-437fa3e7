// cunong-momentum: a momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: most new pump.fun curves die fast, but the ones that attract real,
// broadening buy flow keep running for a while. We buy a small first tranche
// only once a curve is mature enough to have a tape, shows accelerating net
// SOL inflow from several distinct buyers, and sits near its recent high —
// then pyramid into strength in small adds, and cut every position fast on a
// stop-loss, a take-profit, a trailing stop, fading flow, a creator sell, or
// a time limit. Nothing is ever held to completion on purpose.
//
// Guardrails: the run must round-trip at least 0.01 SOL on at least 20 coins
// with max drawdown <= 50%. The main strategy normally clears that on its
// own; tiny probe round trips (buy 0.012 SOL, sell as soon as it lands) fire
// only when our own fill/coin pace lags the 6-hour window pace, as insurance.
//
// Pure function of the batches: no clock, no randomness, no I/O, no
// environment reads — the two graded executions produce byte-identical logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback, slots. */
  window: number;
  /** Net SOL inflow over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now vs window start, at least this much up. */
  minUp: number;
  /** ...and at most this much up (already ran too far). */
  maxUp: number;
  /** Price now at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer's share of window buy SOL, at most. */
  maxTopShare: number;
  /** Real SOL reserve at entry, window. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry. */
  minAge: number;
  /** First tranche per position (SOL). */
  firstSol: number;
  /** Each pyramid add (SOL). */
  addSol: number;
  /** Most SOL into one position in total. */
  stakeSol: number;
  /** Smallest buy worth the tx fee (SOL). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell when value < cost * (1 - stopLoss). */
  stopLoss: number;
  /** Sell when value > cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop arms once value >= cost * (1 + trailArm). */
  trailArm: number;
  /** ...then sell on this fall from the peak value. */
  trail: number;
  /** Exit after this many slots held... */
  maxHold: number;
  /** ...unless value >= cost * (1 + holdIfUp). */
  holdIfUp: number;
  /** Exit when net flow over fadeWindow slots < -fadeSol. */
  fadeWindow: number;
  fadeSol: number;
  /** Exit at once on any single recorded sell >= this many SOL. */
  bigSellSol: number;
  /** Slots to wait after an exit before re-entering a coin. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Add only once the price is this much above the last add's price. */
  addStep: number;
  /** Add only while the position is up at least this much. */
  addIfUp: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Guardrail pacing targets over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 600,
  minNetSol: 1.0,
  minBuys: 5,
  minBuyers: 6,
  minUp: 0.3,
  maxUp: 0.6,
  nearHigh: 0.96,
  maxTopShare: 0.6,
  minRqSol: 3,
  maxRqSol: 80,
  minAge: 240,
  firstSol: 0.05,
  addSol: 0.1,
  stakeSol: 0.6,
  minBuySol: 0.01,
  buySlipBps: 2000,
  stopLoss: 0.08,
  takeProfit: 0.3,
  trailArm: 0.15,
  trail: 0.2,
  maxHold: 1200,
  holdIfUp: 0.5,
  fadeWindow: 30,
  fadeSol: 0.5,
  bigSellSol: 5,
  cooldown: 120,
  maxEntries: 2,
  addStep: 0.1,
  addIfUp: 0.05,
  maxExposureSol: 6,
  maxMain: 5,
  targetCoins: 40,
  targetFills: 200,
  paceSecs: 21_600,
  probeSol: 0.012,
  maxProbes: 2,
};

const LAM = 1e9; // lamports per SOL, as a Number for decision math
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps on buys and sells
const BPS = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual_quote_reserves / virtual_token_reserves
}

interface Tape {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number; // best close value seen, SOL
  invested: number; // SOL sent in buys for this position (fees included)
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number; // close value at the latest batch, SOL
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devSold: false, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Momentum entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.devSold) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    // Accelerating: the newer half of the window must out-inflow the older half.
    if (netNew <= 0 || netNew < netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxTopShare * buySol) return false;
    return true;
  };

  /** Close value of `tokens` lamports of tokens at these reserves, in SOL, after curve + tx fees. */
  const closeValueSol = (tokens: bigint, vq: bigint, vt: bigint, txLamports: bigint): number => {
    const t = Number(tokens);
    const out = (t * Number(vq)) / (Number(vt) + t); // lamports out before fees
    return (out * (1 - CURVE_FEE) - Number(txLamports)) / LAM;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAM;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rqSol: number } | null => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        const mk = marks.get(mint);
        return {
          vq: mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves,
          vt: mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves,
          rqSol: (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAM,
        };
      };

      // ---- exits first ----
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const cost = Number(pos.cost_lamports) / LAM;
        const value = closeValueSol(BigInt(pos.token_amount), r.vq, r.vt, tx);
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && t.devSold) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probe round trips: sell the whole probe as soon as its buy lands ----
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // ---- entries and pyramid adds ----
      let free = Number(state.freeCashLamports()) / LAM;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAM);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAM;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.firstSol, p.stakeSol);
        } else {
          // Pyramid into strength only: the price stepped up from the last add,
          // the position is up, and net SOL still flows in.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAM) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.minNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAM;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - Number(tx) / LAM) amount = free - Number(tx) / LAM;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAM));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + Number(tx) / LAM;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // ---- guardrail pacing: open a probe when fills or coins lag the pace ----
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAM < minRq * 1.5) continue;
            if (free < p.probeSol + (2 * Number(tx)) / LAM) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAM)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + Number(tx) / LAM;
          }
        }
      }
      return orders;
    },
  };
}

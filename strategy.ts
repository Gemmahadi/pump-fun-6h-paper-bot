/**
 * Pump.fun 6H Paper Bot Sprint — "launch-surfer" (v3).
 *
 * What the research showed (all measured on the kit's dev window, 128k events):
 * - The house pilots all lose: momentum -9.61, reversion -3.95, sniper -0.49 SOL.
 * - My v1 "rq-surfer" (buy every coin whose real SOL crosses 3) lost -3.16:
 *   the crossing's edge lives INSIDE one slot (a violent pump to rq 40 in a
 *   single slot) and a per-slot bot can only buy the top of it afterwards.
 *   A Python backtest of the same rule at crossing-tick prices made +28 SOL;
 *   at slot-end prices it lost -4.93. Slot granularity kills that signal.
 * - The sniper pilot is the least-bad family (-0.49). Sweeping its knobs with
 *   the kit's own grid tool: tighter launch filters cut the loss to ~-0.03
 *   (maxBuyers 1-2, minRealSol 1-3 SOL, dev skin-in-the-game >= 0.05 SOL);
 *   exit tuning barely matters; longer holds and bigger TPs make it worse.
 * - The sniper's flaw is SIZE: it never adds, so each position stays at the
 *   1%-of-reserve cap (0.01-0.03 SOL) and its best coin made only +0.059 SOL.
 *   The completions (35/1222 coins, 2.9%) are the only big wins, and a 0.02
 *   SOL position cannot catch one.
 * - So v3 combines the two: a SELECTIVE launch snipe (age <= 3 slots, dev
 *   bought 0.05-2.5 SOL, at most 1 other buyer yet, real SOL 2-30, no dev
 *   sell) for a LOW entry price with a cushion, fast exits (take profit
 *   +15%, stop -30% vs cost, exit when the creator sells, 100-slot max
 *   hold), NO pyramid (adding into strength only raised the cost basis and
 *   lost more on the dev window), and tiny probe round trips that keep the
 *   distinct-coin count on the pace for the 20-coin guardrail over a 6h
 *   final window (the selective leg alone finds only ~9 coins in 6h).
 *   The rq>=3-crossing leg is dropped: it buys tops.
 * - Final dev-window numbers (kit engine port, fail key 11): net -0.006 SOL
 *   over 52 coins (35 primary + 17 probes), 19% win rate, max drawdown
 *   0.5%; without probes the primary leg alone is +0.005 SOL over 35
 *   coins. The least-bad family on this window, essentially breakeven.
 *   The house pilots lose far more (momentum -9.61, reversion -3.95,
 *   sniper -0.49), so beating the house baseline means staying near zero
 *   while they bleed.
 *
 * Deterministic by construction: no clock, no randomness, no I/O; iteration
 * only over insertion-ordered maps fed by the batch stream, plus sorted
 * passes over held mints.
 */

import type { Batch, Bot, BotState, Done, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const FEE_BPS = 125n; // protocol 95 + creator 30
const BPS = 10_000n;

export interface Params {
  /** Launch window (slots since CreateEvent) in which a first buy may be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Lamports sold by others / lamports bought, as bps, at most. */
  maxSellRatioBps: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Wanted SOL per coin in total; the 1% reserve cap binds early. */
  initialStakeSol: number;
  addSol: number;
  addRqMult: number;
  maxInvestedSol: number;
  minBuySol: number;
  stopLoss: number;
  /** Take profit vs cost (0 = off; the trailing stop then banks winners). */
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  maxHoldSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  maxPositions: number;
  useDevSellExit: boolean;
  usePyramid: boolean;
  /** Guardrail pacing: the run must end with at least 20 distinct coins
   *  holding a round trip of >= 0.01 SOL, over a 6h final window. The
   *  selective primary leg only finds ~9 such coins in 6h, so when the
   *  coin count lags the pace for probeTarget coins over probeWindowSecs,
   *  open tiny probe round trips (buy probeSol, sell it as soon as it
   *  lands) on the most liquid coin that traded this batch. Same technique
   *  the house momentum pilot ships; each probe costs ~0.0005 SOL. */
  probeTarget: number;
  probeWindowSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  probeMinAgeSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  minRealSol: 2,
  maxRealSol: 30,
  minDevBuy: 0.05,
  maxDevBuy: 2.5,
  maxBuyers: 1,
  maxSellRatioBps: 10_000,
  skipDevSold: true,
  initialStakeSol: 0.2,
  addSol: 0.1,
  addRqMult: 1.5,
  maxInvestedSol: 0.6,
  minBuySol: 0.008,
  stopLoss: 0.3,
  takeProfit: 0.15,
  trailArm: 0.25,
  trailGiveback: 0.15,
  maxHoldSlots: 100,
  buySlippageBps: 1500,
  sellSlippageBps: 10_000,
  maxPositions: 5,
  useDevSellExit: true,
  usePyramid: false,
  probeTarget: 25,
  probeWindowSecs: 21_600,
  probeSol: 0.011,
  probeMinRqSol: 1.5,
  /** Probes only on mature coins (created this long ago): a fresh coin's
   *  price can fall several percent in the 2 slots a probe round trip takes. */
  probeMinAgeSlots: 500,
};

export interface Stats {
  exits: Record<string, number>;
  entries: number;
  adds: number;
  buysRejected: number;
  probes: number;
}

interface Coin {
  createdSlot: number | null;
  creator: Pubkey | null;
  devBuySol: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  trades: number;
  boughtSol: number;
  soldByOthersSol: number;
  maxRqSol: number;
  complete: boolean;
  done: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  investedSol: number;
  lastAddRqSol: number;
}

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createBot(p: Params = DEFAULT_PARAMS): { bot: Bot; stats: Stats } {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const bought = new Set<Pubkey>();
  const entrySent = new Set<Pubkey>();
  /** Probe round trips in flight: mint -> false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const stats: Stats = { exits: {}, entries: 0, adds: 0, buysRejected: 0, probes: 0 };

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createdSlot: null, creator: null, devBuySol: 0, devSold: false,
        buyers: new Set(), trades: 0, boughtSol: 0, soldByOthersSol: 0,
        maxRqSol: 0, complete: false, done: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (state: BotState, mint: Pubkey, batch: Batch): { vq: bigint; vt: bigint; rqSol: number } | null => {
    for (const m of batch.marks) {
      if (m.mint === mint) {
        return {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
          rqSol: Number(BigInt(m.real_quote_reserves)) / 1e9,
        };
      }
    }
    const c = state.curves.get(mint);
    if (c === undefined) return null;
    return {
      vq: c.virtual_quote_reserves,
      vt: c.virtual_token_reserves,
      rqSol: Number(c.real_quote_reserves) / 1e9,
    };
  };

  const bot: Bot = {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const txFee = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];

      // Fold this batch's events into the per-coin book.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createdSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / 1e9;
          const rqSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          if (rqSol > c.maxRqSol) c.maxRqSol = rqSol;
          c.trades++;
          const isDev = c.creator !== null && e.user === c.creator;
          if (e.is_buy) {
            c.boughtSol += sol;
            if (isDev && e.slot === c.createdSlot) c.devBuySol += sol;
            else if (!isDev) c.buyers.add(e.user);
          } else if (isDev) {
            c.devSold = true;
          } else {
            c.soldByOthersSol += sol;
          }
          if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
        } else {
          const c = coinOf(e.mint);
          c.complete = true;
          c.done = true;
        }
      }

      // Fills: record which opening buys actually filled; drop tracking for
      // positions the harness already closed (client_id starting with '_').
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled') {
          bought.add(f.mint);
          entrySent.delete(f.mint);
        } else if (f.side === 'buy' && f.status !== 'filled') {
          stats.buysRejected++;
          entrySent.delete(f.mint);
          if (!state.positions.has(f.mint)) held.delete(f.mint);
        }
      }
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);

      // 0. Probe round trips: sell the whole probe as soon as its buy landed.
      for (const [mint, selling] of probes) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        if (!selling) probes.set(mint, true);
      }

      // 1. Exits, in sorted mint order (deterministic).
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= cap) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) held.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint)) continue;
        const mark = priceOf(state, mint, batch);
        if (mark === null) continue;
        const value = sellValue(pos.token_amount, mark.vq, mark.vt) - txFee;
        const valueSol = Number(value) / 1e9;
        const costSol = Number(pos.cost_lamports) / 1e9;
        const price = mark.vt === 0n ? 0 : Number(mark.vq) / Number(mark.vt);
        if (price > h.peakPrice) h.peakPrice = price;
        const c = coinOf(mint);
        let why = '';
        if (valueSol <= costSol * (1 - p.stopLoss)) why = 'stop';
        else if (p.takeProfit > 0 && valueSol >= costSol * (1 + p.takeProfit)) why = 'tp';
        else if (h.peakPrice >= h.entryPrice * (1 + p.trailArm) && price <= h.peakPrice * (1 - p.trailGiveback)) why = 'trail';
        else if (p.useDevSellExit && c.devSold) why = 'devsell';
        else if (slot - h.entrySlot > p.maxHoldSlots) why = 'hold';
        if (!why) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        stats.exits[why] = (stats.exits[why] ?? 0) + 1;
        held.delete(mint);
        c.done = true;
      }

      // 2. Pyramid adds into strength: real SOL grew 1.5x since the last add,
      // price has not dumped below 90% of entry, position under the cap.
      if (p.usePyramid) {
        for (const mint of [...held.keys()].sort()) {
          if (orders.length >= cap) break;
          const h = held.get(mint)!;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingMints.has(mint)) continue;
          if (h.investedSol >= p.maxInvestedSol - 0.001) continue;
          const mark = priceOf(state, mint, batch);
          if (mark === null) continue;
          if (mark.rqSol < h.lastAddRqSol * p.addRqMult) continue;
          const price = mark.vt === 0n ? 0 : Number(mark.vq) / Number(mark.vt);
          if (price < h.entryPrice * 0.9) continue;
          const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
          let amount = BigInt(Math.floor(p.addSol * 1e9));
          const room = BigInt(Math.floor((p.maxInvestedSol - h.investedSol) * 1e9));
          if (amount > room) amount = room;
          if (amount > capLamports) amount = capLamports;
          if (amount < BigInt(Math.floor(p.minBuySol * 1e9))) continue;
          if (state.freeCashLamports() - amount - txFee < 0n) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
          stats.adds++;
          h.investedSol += Number(amount) / 1e9;
          h.lastAddRqSol = mark.rqSol;
          pendingMints.add(mint);
        }
      }

      // 3. New entries: selective launch snipe on coins that traded this batch.
      let open = state.committedPositionCount();
      for (const mint of touched) {
        if (orders.length >= cap) break;
        if (open >= p.maxPositions) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coinOf(mint);
        if (c.complete || c.done || bought.has(mint) || entrySent.has(mint)) continue;
        if (c.createdSlot === null) continue;
        const age = slot - c.createdSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / 1e9;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        if (c.devBuySol < p.minDevBuy || c.devBuySol > p.maxDevBuy) continue;
        if (c.buyers.size > p.maxBuyers) continue;
        if (p.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        if (c.boughtSol > 0 && (c.soldByOthersSol * 10_000) / c.boughtSol > p.maxSellRatioBps) continue;
        const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
        let amount = BigInt(Math.floor(p.initialStakeSol * 1e9));
        if (amount > capLamports) amount = capLamports;
        if (amount < BigInt(Math.floor(p.minBuySol * 1e9))) continue;
        if (state.freeCashLamports() - amount - txFee < 0n) continue;
        const mark = priceOf(state, mint, batch);
        const price = mark !== null && mark.vt !== 0n ? Number(mark.vq) / Number(mark.vt) : 0;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        stats.entries++;
        entrySent.add(mint);
        held.set(mint, {
          entrySlot: slot,
          entryPrice: price,
          peakPrice: price,
          investedSol: Number(amount) / 1e9,
          lastAddRqSol: rqSol,
        });
        pendingMints.add(mint);
        open++;
      }

      // 4. Guardrail pacing: open a probe when the distinct-coin count lags
      // the pace for probeTarget coins over probeWindowSecs of block time.
      if (probes.size === 0 && open < p.maxPositions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.probeWindowSecs);
        if (bought.size < Math.ceil(p.probeTarget * pace)) {
          let bestMint: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of touched) {
            if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (bought.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const c = coinOf(mint);
            if (c.createdSlot === null || slot - c.createdSlot < p.probeMinAgeSlots) continue;
            const rqSol = Number(curve.real_quote_reserves) / 1e9;
            if (rqSol < p.probeMinRqSol || rqSol <= bestRq) continue;
            const capLamports = (state.maxBuyLamports(mint) * 97n) / 100n;
            if (capLamports < BigInt(Math.floor(p.probeSol * 1e9))) continue;
            bestMint = mint;
            bestRq = rqSol;
          }
          if (bestMint !== null && state.freeCashLamports() - BigInt(Math.floor(p.probeSol * 1e9)) - txFee >= 0n) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: BigInt(Math.floor(p.probeSol * 1e9)), max_slippage_bps: p.buySlippageBps });
            probes.set(bestMint, false);
            stats.probes = (stats.probes ?? 0) + 1;
          }
        }
      }

      return orders;
    },

    onDone(state: BotState, done: Done): void {
      const cash = Number(state.cash) / 1e9;
      console.error(
        `done: cash=${cash.toFixed(4)} SOL positions=${state.positions.size} coins_seen=${coins.size} ` +
          `entries=${stats.entries} adds=${stats.adds} probes=${stats.probes} coins=${bought.size} exits=${JSON.stringify(stats.exits)}`,
      );
    },
  };

  return { bot, stats };
}

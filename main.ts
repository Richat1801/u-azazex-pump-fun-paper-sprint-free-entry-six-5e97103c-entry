// Pump.fun paper sprint bot.
//
// The hello/batch/orders protocol gives one batch per slot: the bot reads the
// batch, then returns its orders for that slot. The strategy is a short-horizon
// momentum rider built for bonding curves, where the median coin fades fast
// but a minority spike hard before they do:
//
//   * enter only coins with broad, buy-dominated flow (a dense burst of
//     buys from many distinct buyers, heavy buy volume against little sell
//     volume, no single whale dominating), real reserves already in the
//     curve, and a price still near its recent peak — strength, not the
//     first leg down from it;
//   * scale in over several batches, because one batch's buy is capped at a
//     small share of the real reserve, while momentum keeps confirming;
//   * leave quickly: a take-profit ladder into strength, a trailing stop
//     once a position has run, a hard stop, and stagnation/time exits, since
//     holding a faded curve is where paper PnL goes to die;
//   * never re-enter a mint once exited, which also keeps the distinct-coin
//     count climbing toward the guardrail, and relax entry filters late in
//     the window if that count is still short.
//
// Everything is a pure function of the batches seen: no clock, no randomness,
// no network, no environment reads, so two runs emit identical orders.

import { runBot } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 25_000_000n; // 0.025 SOL: comfortably above the 0.01 round-trip bar
const MAX_POSITION_COST = 550_000_000n; // 0.55 SOL target ceiling per coin
const MAX_NEW_PER_BATCH = 2;

interface Tick {
  slot: number;
  price: number; // virtual SOL per virtual token, scaled arbitrarily
  realSol: number;
}

interface Flow {
  slot: number;
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  biggestBuy: number;
  buyers: Set<string>;
}

interface Track {
  firstSlot: number;
  createdSlot: number | null;
  ticks: Tick[];
  flow: Flow[];
  lastTradeSlot: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tookProfit: boolean;
  adds: number;
  lastAddSlot: number;
  lastSellSlot: number;
}

const tracks = new Map<string, Track>();
const heldInfo = new Map<string, Held>();
const attempted = new Set<string>(); // mints ever bought (or buy pending)
let firstSlot = -1;

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { firstSlot: slot, createdSlot: null, ticks: [], flow: [], lastTradeSlot: slot, complete: false };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(virtualSol: string, virtualToken: string): number {
  const vt = Number(virtualToken);
  if (!(vt > 0)) return 0;
  return Number(virtualSol) / vt;
}

// Price roughly `lookback` slots ago, from the sampled tick history.
function priceAgo(t: Track, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const tick of t.ticks) {
    if (tick.slot <= target) best = tick.price;
    else break;
  }
  if (best > 0) return best;
  return t.ticks.length > 0 ? t.ticks[0].price : 0;
}

function recentPeak(t: Track, slot: number, lookback: number): number {
  let peak = 0;
  for (const tick of t.ticks) {
    if (tick.slot >= slot - lookback && tick.price > peak) peak = tick.price;
  }
  return peak;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  biggestBuy: number;
  buyers: number;
}

function flowStats(t: Track, slot: number, window: number): FlowStats {
  const out: FlowStats = { buySol: 0, sellSol: 0, buys: 0, sells: 0, biggestBuy: 0, buyers: 0 };
  const buyers = new Set<string>();
  for (const f of t.flow) {
    if (f.slot < slot - window) continue;
    out.buySol += f.buySol;
    out.sellSol += f.sellSol;
    out.buys += f.buys;
    out.sells += f.sells;
    if (f.biggestBuy > out.biggestBuy) out.biggestBuy = f.biggestBuy;
    for (const b of f.buyers) buyers.add(b);
  }
  out.buyers = buyers.size;
  return out;
}

interface Candidate {
  mint: string;
  score: number;
  realSol: number;
  momentum: number;
  snipe: boolean;
}

// Score a coin for a fresh entry; -1 means "not now". `relax` in [0,1] loosens
// the filters late in the window when the distinct-coin guardrail is at risk.
function entryScore(mint: string, slot: number, relax: number): Candidate | null {
  const t = tracks.get(mint);
  if (t === undefined || t.complete || t.ticks.length < 4) return null;
  const last = t.ticks[t.ticks.length - 1];
  if (last.slot !== slot) return null; // only coins trading right now
  const age = slot - (t.createdSlot ?? t.firstSlot);
  if (age > 9000) return null;

  const realSol = last.realSol;

  // Snipe lane: the cheapest moment on a bonding curve is its first slots,
  // before the crowd's buys walk the price up. A coin that has already
  // pulled in real SOL within ~150 slots, with almost no selling yet, is
  // bought immediately at whatever the per-batch cap allows (the cap is
  // small this early; scale-ins below build the position as reserves grow).
  if (age <= 150 && realSol >= 1.2 && realSol <= 9) {
    const flow = flowStats(t, slot, 375);
    if (flow.buys >= 1 && flow.buys <= 9 && flow.sellSol <= 0.25 * flow.buySol) {
      // Youngest, least-run coins first: every extra buy before ours is
      // price we pay for someone else's entry.
      return { mint, score: 3 - realSol / 20 - age / 1000, realSol, momentum: 0, snipe: true };
    }
    return null; // young but not clean: do not fall through to momentum
  }
  if (age < 8) return null;
  const minReal = 25 - 22 * relax;
  if (realSol < minReal || realSol > 75 + 40 * relax) return null;

  const flow = flowStats(t, slot, 375);
  if (flow.buys < 28 - Math.round(18 * relax)) return null;
  if (flow.buyers < 12 - Math.round(7 * relax)) return null;
  if (flow.buySol < 12 - 10 * relax) return null;
  if (flow.sellSol > (0.5 + 0.3 * relax) * flow.buySol) return null;
  if (flow.biggestBuy > 0.62 * flow.buySol && flow.buys < 14) return null;

  const ref = priceAgo(t, slot, 225);
  if (!(ref > 0) || !(last.price > 0)) return null;
  const momentum = last.price / ref - 1;
  if (momentum < 0.05 - 0.05 * relax) return null;
  if (momentum > 1.2) return null; // vertical: the exit liquidity is us
  const peak = recentPeak(t, slot, 375);
  if (peak > 0 && last.price < peak * (0.93 - 0.1 * relax)) return null; // already rolling over

  const breadth = Math.min(flow.buyers, 24) / 24;
  const flowRatio = flow.buySol / (flow.buySol + flow.sellSol + 1e-9);
  const sizeTerm = Math.min(Math.log10(realSol + 1), 1.7);
  const momTerm = Math.min(momentum, 0.85);
  const score = 2.1 * momTerm + 1.15 * breadth + 0.9 * flowRatio + 0.55 * sizeTerm
    - 0.35 * Math.max(0, momentum - 0.7);
  return { mint, score, realSol, momentum, snipe: false };
}

await runBot({
  onBatch(state: any, batch: any) {
    const slot: number = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: any[] = [];

    // ---- fold this batch's events into per-coin tracks
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = trackFor(e.mint, slot);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        const p = priceOf(e.virtual_sol_reserves, e.virtual_token_reserves);
        if (p > 0) t.ticks.push({ slot, price: p, realSol: 0 });
      } else if (e.event === 'TradeEvent') {
        touched.add(e.mint);
        t.lastTradeSlot = slot;
        const p = priceOf(e.virtual_sol_reserves, e.virtual_token_reserves);
        const realSol = Number(e.real_sol_reserves) / LAMPORTS;
        const lastTick = t.ticks[t.ticks.length - 1];
        if (p > 0) {
          if (lastTick !== undefined && lastTick.slot === slot) {
            lastTick.price = p;
            lastTick.realSol = realSol;
          } else {
            t.ticks.push({ slot, price: p, realSol });
          }
        }
        let f = t.flow[t.flow.length - 1];
        if (f === undefined || f.slot !== slot) {
          f = { slot, buySol: 0, sellSol: 0, buys: 0, sells: 0, biggestBuy: 0, buyers: new Set() };
          t.flow.push(f);
        }
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (e.is_buy) {
          f.buySol += sol;
          f.buys += 1;
          if (sol > f.biggestBuy) f.biggestBuy = sol;
          f.buyers.add(e.user);
        } else {
          f.sellSol += sol;
          f.sells += 1;
        }
      } else if (e.event === 'CompleteEvent') {
        t.complete = true;
      }
      // prune history that can no longer influence a decision
      while (t.ticks.length > 2 && t.ticks[0].slot < slot - 4500) t.ticks.shift();
      while (t.flow.length > 0 && t.flow[0].slot < slot - 900) t.flow.shift();
    }

    // ---- register fills: fresh positions get their exit bookkeeping
    for (const fill of batch.fills) {
      // A buy that never filled did not spend the mint's one entry: let a
      // later batch try again if the coin still qualifies.
      if (fill.side === 'buy' && fill.status !== 'filled' && !state.positions.has(fill.mint)) {
        attempted.delete(fill.mint);
      }
      if (fill.side === 'buy' && fill.status === 'filled' && !heldInfo.has(fill.mint)) {
        heldInfo.set(fill.mint, {
          entrySlot: slot, peakRatio: 1, tookProfit: false, adds: 0, lastAddSlot: slot, lastSellSlot: -10000,
        });
      }
    }
    for (const mint of [...heldInfo.keys()]) {
      if (!state.positions.has(mint)) {
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
        }
        if (!buyPending) heldInfo.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than opening one
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const info = heldInfo.get(mint) ?? {
        entrySlot: slot, peakRatio: 1, tookProfit: false, adds: 0, lastAddSlot: slot, lastSellSlot: -10000,
      };
      heldInfo.set(mint, info);
      const age = slot - info.entrySlot;
      let ratio = 1;
      if (curve !== undefined && curve.virtual_token_reserves > 0n && pos.cost_lamports > 0n) {
        const markValue = (pos.token_amount * curve.virtual_quote_reserves)
          / curve.virtual_token_reserves;
        ratio = Number(markValue) / Number(pos.cost_lamports);
      }
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const t = tracks.get(mint);
      const quietFor = t === undefined ? age : slot - t.lastTradeSlot;

      let sellFraction = 0;
      if (ratio >= 1.55) sellFraction = 1; // bank a spike whole
      else if (ratio >= 1.3 && !info.tookProfit) sellFraction = 0.5; // ladder out
      else if (info.peakRatio >= 1.07 && ratio <= info.peakRatio * 0.94) sellFraction = 1;
      else if (ratio <= 0.84) sellFraction = 1; // hard stop, wide enough for curve noise
      else if (age >= 1200) sellFraction = 1; // ~8 minutes is an eternity here
      else if (age >= 450 && ratio < 1.03) sellFraction = 1; // stagnation
      else if (age >= 300 && quietFor >= 450 && ratio < 1.1) sellFraction = 1;

      // A curve that cannot fill a sell (completed, drained) must not be
      // retried every batch: cool down between attempts.
      if (curve !== undefined && curve.complete) sellFraction = 0;
      if (slot - info.lastSellSlot < 240) sellFraction = 0;
      if (sellFraction > 0 && pos.token_amount > 0n) {
        info.lastSellSlot = slot;
        const amount = sellFraction >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 1500 });
          if (sellFraction < 1) info.tookProfit = true;
          pendingSell.add(mint);
        }
      }
    }

    // ---- scale-ins: at most one small add, only to a clear winner.
    // (Aggressive adding chases the curve top and was the single biggest
    // loss source in local grading; the first clip is the trade.)
    let cashLeft: bigint = state.freeCashLamports();
    for (const o of orders) cashLeft -= state.txFeeLamports();
    if (orders.length < 14) {
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;
        const info = heldInfo.get(mint);
        if (info === undefined || info.adds >= 1) continue;
        if (slot - info.entrySlot > 600 || slot - info.lastAddSlot < 60) continue;
        if (pos.cost_lamports >= MAX_POSITION_COST) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const markValue = curve.virtual_token_reserves > 0n
          ? (pos.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves
          : 0n;
        const ratio = pos.cost_lamports > 0n
          ? Number(markValue) / Number(pos.cost_lamports)
          : 1;
        if (ratio < 1.15 || ratio > 1.45) continue; // only press a proven winner
        const t = tracks.get(mint);
        if (t === undefined) continue;
        const flow = flowStats(t, slot, 300);
        if (flow.buys < 15 || flow.sellSol > 0.35 * flow.buySol) continue;
        const cap = state.maxBuyLamports(mint);
        let size = (cap * 9n) / 10n;
        const room = MAX_POSITION_COST - pos.cost_lamports;
        if (size > room) size = room;
        if (size < 8_000_000n) continue; // adds may be small while reserves are young
        if (size + state.txFeeLamports() > cashLeft) continue;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 450 });
        cashLeft -= size + state.txFeeLamports();
        info.adds += 1;
        info.lastAddSlot = slot;
        pendingBuy.add(mint);
        if (orders.length >= 14) break;
      }
    }

    // ---- fresh entries
    const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0 && orders.length < 14) {
      // Relax late if the 20-coin guardrail is not yet in reach: the window
      // is six hours (~54k slots), so start loosening after ~40% of it.
      let relax = 0;
      if (attempted.size < 20 && elapsed > 20000) relax = 0.55;
      if (attempted.size < 20 && elapsed > 36000) relax = 1;

      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (attempted.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const c = entryScore(mint, slot, relax);
        if (c !== null) candidates.push(c);
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : 1));

      let opened = 0;
      for (const c of candidates) {
        if (opened >= Math.min(openSlots, MAX_NEW_PER_BATCH)) break;
        if (orders.length >= 14) break;
        if (!c.snipe && c.score < 1.55 - 0.55 * relax) continue; // quality floor
        const cap = state.maxBuyLamports(c.mint);
        // Snipes take nearly the whole per-batch cap: it is tiny this early
        // and the price only walks away. Momentum clips stay modest.
        let size = c.snipe ? (cap * 95n) / 100n : (cap * 7n) / 10n;
        if (!c.snipe) {
          const convictionCap = BigInt(Math.round((0.16 + 0.11 * Math.min(c.score, 2.4)) * LAMPORTS));
          if (size > convictionCap) size = convictionCap;
        }
        if (size < (c.snipe ? 11_000_000n : MIN_BUY)) continue;
        if (size + state.txFeeLamports() > cashLeft) continue;
        orders.push({
          side: 'buy', mint: c.mint, quote_lamports: size,
          max_slippage_bps: c.snipe ? 1500 : 450,
        });
        cashLeft -= size + state.txFeeLamports();
        attempted.add(c.mint);
        opened += 1;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

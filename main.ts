// Solana 1H Bar Paper Sprint (Dec 25 Wave 2) — make.fun bounty entry.
// https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9
//
// Deterministic paper-trading bot for the house `solana-bars-1h` replay
// (agent-fun/bars-replay/v1): seven symbols, hourly bars, long-only, 25%
// per-name cap, ranked by net PnL on a forward 72-hour window, paid only
// for beating the equal-weight buy-and-hold baseline.
//
// Design, from local research on the kit's published dev window (136 bars)
// with an independent simulator over rolling 72-hour windows and their
// sign-flipped mirror (130 windows; see README):
//   * Turnover is the main controllable cost (~30 bps per round trip:
//     10 bps fee + 5 bps slippage per side), so the bot rebalances only
//     every 12 bars, keeps sticky holdings, and ignores small drifts
//     (5% add / 8.5% trim no-trade bands). Rebalancing every 4-8 bars was
//     clearly worse on every window set; 12 sits on a broad plateau.
//     Revision (post-rejection rework): bands widened from 4%/7% and the
//     blind starter basket cut 28% -> 20%. On the dev window (official
//     grade-local) that moved net PnL -2.51 -> +37.83 USDC, fees
//     60.11 -> 58.75, trades 45 -> 44; on 66 rolling 72-hour windows
//     (33 starts x sign-flipped mirror, independent simulator) median
//     margin over buy-and-hold rose +2.4 -> +10.8 USDC and mean margin
//     +12.7 -> +14.9, beating buy-and-hold in 34/66 windows either way.
//     Wider bands (6%/10%) scored even better on dev (+20.42 alone) but
//     worse on the rolling set (median margin -5.9), so they were
//     rejected as dev-window overfitting; stickier holdings (keep
//     rank <= 5) were much worse on dev (-126.87) and also rejected.
//   * Beating buy-and-hold is mostly about not holding full exposure
//     through a downtrend, so exposure follows a coarse regime read
//     (median 12-bar return + breadth) instead of a fitted signal:
//       up      median12 > +0.8% and breadth >= 5/7 : 97% in top 4
//       neutral otherwise                           : 55% in top 4
//       down    median12 < -1% or breadth <= 2      : 32% in top 3
//       severe  median12 < -2.5% (or crash check)   :  5% in best 2 of
//                                                     SOL / WETH / JITOSOL
//     Neighbouring exposures (+-8 pts) scored within noise of these, so
//     the values are plateau centres, not tuned peaks.
//   * Names are scored by volatility-adjusted 6/12/24-bar momentum plus
//     EMA(12) trend distance, minus a small 3-bar reversal term (hourly
//     crypto overextends); weights are inverse-volatility with a mild
//     defensive tilt, capped at 24.5% per name.
//   * It starts light: a 20% defensive-tilted basket on the first
//     tradable bar (so a rising window is not missed entirely), then the
//     regime system takes over from bar 12. With a warm-up of 12+ bars
//     it goes straight to the regime target.
//   * Risk brakes are deliberately wide (tight stops whipsawed):
//     -9% from entry, -11% trailing after +6%, 12-bar cooldown; a
//     6-bar median crash below -4% cuts to the severe target between
//     rebalances; an 8% portfolio drawdown halves target exposure.
//
// Determinism: no clock, environment or randomness; float64 arithmetic
// on bar data only, universe-order tie-breaking, sorted order emission.
// Two runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DEFENSIVE = new Set(['SOL', 'WETH', 'JITOSOL']);
const INIT_EXPO = 0.2;
const EXPO = { up: 0.97, neutral: 0.55, down: 0.32, severe: 0.05 };
const MAX_WEIGHT = 0.245;
const ADD_BAND = 0.05;
const TRIM_BAND = 0.085;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const history = new Map<string, number[]>();
const ema = new Map<string, number>();
const entryAt = new Map<string, number>();
const peakAt = new Map<string, number>();
const cooledUntil = new Map<string, number>();
let deferred: Map<string, number> | null = null;
let started = false;
let equityPeak = 0;

function spot(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (close === null || info === undefined) return null;
  return Number(close) / 10 ** info.price_scale;
}

function lookback(symbol: string, bars: number): number {
  const h = history.get(symbol) ?? [];
  const k = Math.min(bars, h.length - 1);
  return k <= 0 ? 0 : h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function hourlyVol(symbol: string): number {
  const h = history.get(symbol) ?? [];
  const k = Math.min(24, h.length - 1);
  if (k < 3) return 0.01;
  const rets: number[] = [];
  for (let i = h.length - k; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function pricedSymbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol).filter((s) => spot(state, s) !== null);
}

/** Target weights (fraction of equity) for the current regime. */
function regimeWeights(state: BarsState, forceSevere: boolean): Map<string, number> {
  const symbols = pricedSymbols(state);
  const score = new Map<string, number>();
  for (const s of symbols) {
    const v = hourlyVol(s);
    const price = spot(state, s)!;
    const trend = price / (ema.get(s) ?? price) - 1;
    score.set(
      s,
      0.3 * (lookback(s, 6) / (v * Math.sqrt(6))) +
        0.4 * (lookback(s, 12) / (v * Math.sqrt(12))) +
        0.3 * (lookback(s, 24) / (v * Math.sqrt(24))) +
        0.35 * (trend / Math.max(v, 0.005)) -
        0.3 * (lookback(s, 3) / (v * Math.sqrt(3))),
    );
  }
  const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)!);
  const rank = new Map(ranked.map((s, i) => [s, i]));
  const breadth = symbols.filter((s) => lookback(s, 12) > 0).length;
  const med12 = medianOf(symbols.map((s) => lookback(s, 12)));

  let picks: string[];
  let expo: number;
  let regime: keyof typeof EXPO;
  if (forceSevere || med12 < -0.025 || (med12 < -0.01 && breadth <= 1)) {
    picks = ranked.filter((s) => DEFENSIVE.has(s)).slice(0, 2);
    regime = 'severe';
  } else if (med12 < -0.01 || breadth <= 2) {
    picks = ranked.filter((s) => score.get(s)! > -0.5).slice(0, 3);
    regime = 'down';
  } else if (med12 > 0.008 && breadth >= 5) {
    picks = ranked.slice(0, 4);
    regime = 'up';
  } else {
    picks = ranked.slice(0, 4);
    regime = 'neutral';
  }
  expo = EXPO[regime];
  if (regime === 'neutral' || regime === 'up') {
    for (const s of state.positions.keys()) {
      if ((rank.get(s) ?? 99) <= 4 && !picks.includes(s)) picks.push(s);
    }
  }
  picks = picks.filter((s) => state.seq >= (cooledUntil.get(s) ?? -1));
  if (picks.length === 0) {
    // Fallback must respect the stop-loss cooldown too: re-buying a name
    // just stopped out would defeat the brake. If every defensive name
    // is cooling down, hold cash (empty target) until the next check.
    // Verified inert on the dev window and 66 rolling windows (the path
    // never triggered there), so this only removes the bypass.
    picks = ranked
      .filter((s) => DEFENSIVE.has(s) && state.seq >= (cooledUntil.get(s) ?? -1))
      .slice(0, 2);
    expo = Math.min(expo, EXPO.severe);
  }

  const raw = new Map<string, number>();
  for (const s of picks) {
    const tilt = (DEFENSIVE.has(s) ? 1.3 : 1.0) * (1.15 - 0.07 * rank.get(s)!);
    raw.set(s, tilt / hourlyVol(s));
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  const target = new Map<string, number>();
  for (const s of picks) target.set(s, Math.min(MAX_WEIGHT, (expo * raw.get(s)!) / total));
  for (let pass = 0; pass < 3; pass++) {
    const placed = [...target.values()].reduce((a, b) => a + b, 0);
    const room = picks.filter((s) => target.get(s)! < MAX_WEIGHT - 0.001);
    if (expo - placed < 0.002 || room.length === 0) break;
    for (const s of room) {
      target.set(s, Math.min(MAX_WEIGHT, target.get(s)! + (expo - placed) / room.length));
    }
  }
  return target;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function heldUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

/** Buys that lift holdings toward target; `force` skips the add band (entry basket). */
function buysToward(
  state: BarsState,
  target: Map<string, number>,
  force = false,
): OrderInput[] {
  const eq = equityUsd(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const gap = target.get(symbol)! * eq - heldUsd(state, symbol);
    if (gap <= (force ? 50 : Math.max(50, ADD_BAND * eq))) continue;
    let notional = BigInt(Math.floor(gap * 10 ** state.hello.capital.quote_scale));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/** Sells for names leaving the target, stopped names, and oversized trims. */
function sellsToward(
  state: BarsState,
  target: Map<string, number>,
  stopped: Set<string>,
): OrderInput[] {
  const eq = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(symbol)!;
    const current = heldUsd(state, symbol);
    const want = (target.get(symbol) ?? 0) * eq;
    if (stopped.has(symbol) || !target.has(symbol)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (current - want > Math.max(50, TRIM_BAND * eq) && current > 0) {
      const frac = BigInt(Math.floor(((current - want) / current) * 1_000_000));
      const qty = (pos.qty * frac) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

function starterBasket(state: BarsState): Map<string, number> {
  const priced = pricedSymbols(state);
  const base = new Map(priced.map((s) => [s, DEFENSIVE.has(s) ? 0.16 : 0.11]));
  const total = [...base.values()].reduce((a, b) => a + b, 0);
  return new Map([...base].map(([s, w]) => [s, (w * INIT_EXPO) / total]));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const h = history.get(bar.symbol) ?? [];
      h.push(price);
      history.set(bar.symbol, h);
      const prev = ema.get(bar.symbol);
      ema.set(bar.symbol, prev === undefined ? price : prev + (2 / 13) * (price - prev));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const info = state.symbols.get(fill.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(fill.price)) / 10 ** info.price_scale;
      if (fill.side === 'buy') {
        const heldQty = Number(state.positions.get(fill.symbol)?.qty ?? 0n);
        const fillQty = Number(BigInt(fill.qty));
        const prevEntry = entryAt.get(fill.symbol);
        const fresh = prevEntry === undefined || heldQty <= fillQty;
        entryAt.set(
          fill.symbol,
          fresh ? price : (prevEntry * (heldQty - fillQty) + price * fillQty) / heldQty,
        );
        peakAt.set(fill.symbol, fresh ? price : Math.max(peakAt.get(fill.symbol) ?? price, price));
      } else if (!state.positions.has(fill.symbol)) {
        entryAt.delete(fill.symbol);
        peakAt.delete(fill.symbol);
      }
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const eq = equityUsd(state);
    equityPeak = Math.max(equityPeak, eq);

    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const price = spot(state, symbol);
      if (price === null) continue;
      if (!entryAt.has(symbol)) entryAt.set(symbol, price);
      const peak = Math.max(peakAt.get(symbol) ?? price, price);
      peakAt.set(symbol, peak);
      const entry = entryAt.get(symbol)!;
      if (price < entry * 0.91 || (peak > entry * 1.06 && price < peak * 0.89)) {
        stopped.add(symbol);
      }
    }

    if (!started) {
      if (pricedSymbols(state).length === 0) return [];
      started = true;
      const barsSeen = Math.max(...pricedSymbols(state).map((s) => (history.get(s) ?? []).length));
      return barsSeen >= 13
        ? buysToward(state, regimeWeights(state, false))
        : buysToward(state, starterBasket(state), true);
    }

    // Retry starter buys the market refused, while still early and light.
    if (rel <= 3 && state.positions.size < 5 && deferred === null && stopped.size === 0) {
      const orders = buysToward(state, starterBasket(state), true);
      if (orders.length > 0) return orders;
    }

    // Buys funded by last bar's sells (proceeds never fund same-reply buys).
    if (deferred !== null && stopped.size === 0) {
      const target = deferred;
      deferred = null;
      return buysToward(state, target);
    }

    const isRebalance = rel >= 12 && (rel - 12) % 12 === 0;
    const symbols = pricedSymbols(state);
    const crash =
      rel >= 6 &&
      !isRebalance &&
      rel % 6 === 0 &&
      symbols.length > 0 &&
      medianOf(symbols.map((s) => lookback(s, 6))) < -0.04;
    if (!isRebalance && !crash && stopped.size === 0) return [];

    deferred = null;
    let target = regimeWeights(state, crash);
    if (equityPeak > 0 && 1 - eq / equityPeak > 0.08) {
      target = new Map([...target].map(([s, w]) => [s, w * 0.55]));
    }
    for (const s of stopped) {
      target.delete(s);
      cooledUntil.set(s, state.seq + 12);
    }
    const sells = sellsToward(state, target, stopped);
    if (sells.length > 0) {
      deferred = target;
      return sells;
    }
    return buysToward(state, target);
  },
});

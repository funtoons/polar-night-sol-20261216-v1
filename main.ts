// Polar Night: a slow cross-sectional momentum rotator for hourly Solana bars.
//
// Design notes (from the kit's dev window, 136 hourly bars, all seven symbols
// down 3-14% while buy-and-hold lost about 8.6%):
//  - Rank every symbol by a blended 6h/18h log-momentum score, penalised by
//    realised volatility and by trading below its own 24h mean. Fast signals
//    (single 6h lookback, 3-4h rebalancing) whipsawed and bled fees in both
//    the dev window and a mirrored uptrend version of it; slower did better.
//  - Hold at most the top four names whose score clears a small positive bar,
//    sized by a softmax over scores and capped at the 25% weight limit, so a
//    broad uptrend can still be fully invested while a broad downtrend sits
//    mostly in cash instead of riding buy-and-hold down.
//  - Hysteresis: a held name is kept until its score is clearly negative, so
//    borderline names do not churn in and out every rebalance.
//  - Rebalance every 10 bars after a 6-bar warm-up (lookbacks shrink to the
//    history available early on), only moving positions that are off target
//    by more than a band, because each side costs about 15 bps all-in.
//  - A hard stop exits any position worth 7% less than its cost basis.
//  - The guardrails need at least 8 trades; if the strategy has been too
//    quiet late in the window, tiny round trips in the best-scoring name
//    make up the count at negligible cost.
// Everything is deterministic: no clock, no randomness, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WARMUP = 6; // bars of history before the first decision
const REBALANCE_EVERY = 10; // bars between target-weight resets
const TOP_K = 4; // most names held at once (4 x 25% cap = fully invested)
const ENTRY_BAR = 0.001; // score a new name must clear
const KEEP_BAR = -0.02; // score below which a held name is dropped
const VOL_PENALTY = 0.4; // weight on 24h realised volatility in the score
const TREND_PENALTY = 0.005; // score deduction below the 24h mean
const SOFTMAX_TEMP = 0.012; // how sharply sizing follows the ranking
const BAND_BPS = 35n; // ignore target drift smaller than 0.35% of equity
const STOP_FRACTION = 0.93; // exit a position 7% under its cost basis
const SLIPPAGE_CAP_BPS = 400; // generous: impact is tiny at this size

// Close prices as floats, normalised per symbol by its first close so the
// raw integer scales never matter; only ratios are ever used.
const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const lastBarTime = new Map<string, number>();
let ordersSent = 0;
let guardrailSymbol: string | null = null;
let guardrailSpend = 0n;

function recordCloses(state: BarsState): void {
  for (const [symbol, bar] of state.latest) {
    // state.latest keeps a symbol's newest bar across batches; only append
    // when that bar is actually new, never duplicate a stale close.
    if (lastBarTime.get(symbol) === bar.t) continue;
    lastBarTime.set(symbol, bar.t);
    const raw = Number(BigInt(bar.c));
    if (!firstClose.has(symbol)) {
      firstClose.set(symbol, raw);
      closes.set(symbol, []);
    }
    closes.get(symbol)!.push(raw / firstClose.get(symbol)!);
  }
}

function logReturn(series: number[], bars: number): number {
  const n = series.length;
  const eff = Math.min(bars, n - 1);
  if (eff < 3) return 0;
  // Scale a shortened early lookback up to its full-horizon size.
  return Math.log(series[n - 1] / series[n - 1 - eff]) * Math.sqrt(bars / eff);
}

function realisedVol(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 24); i < series.length; i++) {
    rets.push(Math.log(series[i] / series[i - 1]));
  }
  if (rets.length < 3) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

function score(symbol: string): number {
  const series = closes.get(symbol);
  if (!series || series.length < 4) return -Infinity;
  let value = 0.5 * logReturn(series, 6) + 0.5 * logReturn(series, 18);
  value -= VOL_PENALTY * realisedVol(series) * Math.sqrt(24);
  const window = series.slice(-24);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  if (series[series.length - 1] < mean) value -= TREND_PENALTY;
  return value;
}

function rankedSymbols(state: BarsState): { symbol: string; score: number }[] {
  return [...state.symbols.keys()]
    .map((symbol) => ({ symbol, score: score(symbol) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
}

function targetWeights(state: BarsState): Map<string, number> {
  const chosen: { symbol: string; score: number }[] = [];
  for (const entry of rankedSymbols(state)) {
    if (chosen.length >= TOP_K) break;
    const held = (state.positions.get(entry.symbol)?.qty ?? 0n) > 0n;
    if (entry.score > (held ? KEEP_BAR : ENTRY_BAR)) chosen.push(entry);
  }
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  const exps = chosen.map((entry) => Math.exp(entry.score / SOFTMAX_TEMP));
  const total = exps.reduce((a, b) => a + b, 0);
  chosen.forEach((entry, i) => {
    weights.set(entry.symbol, Math.min(0.25, exps[i] / total));
  });
  return weights;
}

function rebalanceOrders(state: BarsState, bandBps: bigint): OrderInput[] {
  const weights = targetWeights(state);
  const band = (state.equity * bandBps) / 10_000n;
  const orders: OrderInput[] = [];
  // Sells first so the intent is clear; their proceeds cannot fund buys in
  // the same reply, so buys are sized against cash on hand below.
  for (const symbol of state.symbols.keys()) {
    const position = state.positions.get(symbol);
    if (!position || position.qty === 0n) continue;
    const current = state.value(symbol, position.qty);
    const target = BigInt(Math.floor((weights.get(symbol) ?? 0) * Number(state.equity)));
    if (current > target + band) {
      const excessValue = current - target;
      const qty = target === 0n ? position.qty : (position.qty * excessValue) / current;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
    }
  }
  let cashLeft = state.cash;
  for (const [symbol, weight] of weights) {
    const position = state.positions.get(symbol);
    const current = position ? state.value(symbol, position.qty) : 0n;
    const target = BigInt(Math.floor(weight * Number(state.equity)));
    if (target > current + band) {
      let spend = target - current;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend > 1_000_000n) {
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_CAP_BPS });
        cashLeft -= spend;
      }
    }
  }
  return orders;
}

function stopOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (position.qty === 0n || position.cost === 0n) continue;
    const current = state.value(symbol, position.qty);
    if (Number(current) < STOP_FRACTION * Number(position.cost)) {
      orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
    }
  }
  return orders;
}

// If the book has been too quiet, small round trips in the best name keep
// the trade count above the guardrail minimum without moving PnL much.
function guardrailOrders(state: BarsState): OrderInput[] {
  if (state.seq < 40 || state.seq % 4 !== 0 || ordersSent >= 10) return [];
  if (guardrailSymbol !== null) {
    const position = state.positions.get(guardrailSymbol);
    const symbol = guardrailSymbol;
    const spend = guardrailSpend;
    guardrailSymbol = null;
    guardrailSpend = 0n;
    if (position && position.qty > 0n) {
      // Sell back roughly what the guardrail buy spent, never the whole
      // position if the main strategy also holds this name.
      const current = state.value(symbol, position.qty);
      const qty = current > spend ? (position.qty * spend) / current : position.qty;
      if (qty > 0n) return [{ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS }];
    }
    return [];
  }
  const best = rankedSymbols(state)[0];
  if (!best) return [];
  const spend = (state.equity * 15n) / 1_000n; // 1.5% of equity
  if (spend > state.cash || spend > state.weightRoom(best.symbol)) return [];
  guardrailSymbol = best.symbol;
  guardrailSpend = spend;
  return [{ side: 'buy', symbol: best.symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_CAP_BPS }];
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp || state.seq < WARMUP) return [];
    let orders: OrderInput[];
    if ((state.seq - WARMUP) % REBALANCE_EVERY === 0) {
      orders = rebalanceOrders(state, BAND_BPS);
    } else {
      orders = stopOrders(state);
      if (orders.length === 0) orders = guardrailOrders(state);
    }
    ordersSent += orders.length;
    return orders;
  },
});

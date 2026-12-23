import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// A small, deterministic long-only rotation model.  All decisions use closes that
// have already arrived in the current batch; fills therefore occur at the next open.
const LOOKBACK = 24;
const SHORT_LOOKBACK = 6;
const REBALANCE_EVERY = 4;
const MAX_HOLDINGS = 2;
const MAX_SLIPPAGE_BPS = 25;
const STOP_BPS = 600;
const MAX_HOLD_BARS = 8;
const SWITCH_EDGE_BPS = 45;

const closes = new Map<string, bigint[]>();
const highSinceEntry = new Map<string, bigint>();
let nextRebalance = LOOKBACK;
let pendingBuys: string[] | null = null;
const enteredAt = new Map<string, number>();

function ret(series: bigint[], bars: number): number | null {
  if (series.length <= bars) return null;
  const a = series[series.length - 1];
  const b = series[series.length - 1 - bars];
  if (a <= 0n || b <= 0n) return null;
  return Math.log(Number(a) / Number(b));
}

function volatility(series: bigint[]): number {
  if (series.length < 8) return 0.04;
  const n = Math.min(24, series.length - 1);
  const rs: number[] = [];
  for (let i = series.length - n; i < series.length; i++) {
    const p = Number(series[i - 1]);
    const q = Number(series[i]);
    if (p > 0 && q > 0) rs.push(Math.log(q / p));
  }
  if (rs.length < 4) return 0.04;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function ranked(state: BarsState): { symbol: string; score: number; vol: number }[] {
  const out: { symbol: string; score: number; vol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = closes.get(symbol) ?? [];
    const long = ret(s, LOOKBACK);
    const short = ret(s, SHORT_LOOKBACK);
    if (long === null || short === null) continue;
    // Trend persistence plus a mild short-horizon pullback preference.  The
    // pullback term is bounded, so a one-bar shock cannot dominate the rank.
    const score = long * 0.72 + short * 0.28;
    const recentHigh = s.slice(-SHORT_LOOKBACK).reduce((a, b) => a > b ? a : b, 0n);
    const pullback = recentHigh > 0n ? Math.log(Number(s[s.length - 1]) / Number(recentHigh)) : 0;
    const dip = pullback < -0.002 && pullback > -0.025 && long > 0;
    // Do not deploy into a broad downtrend.  A positive short impulse may
    // still qualify, but only when the 24-hour trend is not deeply negative.
    if (long > -0.004 && (score > 0.0015 || short > 0.006 || dip)) out.push({ symbol, score, vol: volatility(s) });
  }
  out.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  return out;
}

function buys(state: BarsState, symbols: readonly string[], rankedRows: readonly { symbol: string; vol: number }[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const available = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (available.length === 0) return [];
  const rows = available.map((s) => rankedRows.find((r) => r.symbol === s)).filter((x): x is { symbol: string; vol: number } => x !== undefined);
  if (rows.length === 0) return [];
  const inverse = rows.map((r) => 1 / r.vol);
  const total = inverse.reduce((a, b) => a + b, 0);
  const cap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const orders: BuyInput[] = [];
  for (let i = 0; i < rows.length && orders.length < caps.max_orders_per_bar; i++) {
    const raw = BigInt(Math.max(1, Math.floor(Number(state.cash) * inverse[i] / total)));
    const notional = raw < cap ? raw : cap;
    if (notional >= BigInt(fees.min_notional_quote_units)) orders.push({ side: 'buy', symbol: rows[i].symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onHello(state) { nextRebalance = Math.max(LOOKBACK, state.warmupBars); },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const c = state.close(symbol);
      series.push(c);
      closes.set(symbol, series);
      if (c !== null && state.positions.has(symbol)) {
        const oldHigh = highSinceEntry.get(symbol) ?? c;
        if (c > oldHigh) highSinceEntry.set(symbol, c);
      }
    }
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        const c = closes.get(fill.symbol)?.at(-1);
        if (c !== undefined && c !== null) highSinceEntry.set(fill.symbol, c);
        enteredAt.set(fill.symbol, batch.seq);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        highSinceEntry.delete(fill.symbol);
        enteredAt.delete(fill.symbol);
      }
    }
    const rows = ranked(state);
    if (pendingBuys !== null) {
      const want = pendingBuys; pendingBuys = null;
      return buys(state, want, rows);
    }
    if (batch.seq < nextRebalance) return [];
    if (rows.length === 0) {
      return [...state.positions].map(([symbol, position]) => ({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const target = rows.slice(0, Math.min(MAX_HOLDINGS, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar)).map((r) => r.symbol);
    const bestScore = rows[0].score;
    const turnoverEdge = Math.max(SWITCH_EDGE_BPS, (state.hello.fees.fee_bps + state.hello.fees.slippage_bps) * 2) / 10_000;
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const series = closes.get(symbol) ?? [];
      const price = series.at(-1) ?? 0n;
      const high = highSinceEntry.get(symbol) ?? price;
      const stopped = high > 0n && price * 10_000n < high * BigInt(10_000 - STOP_BPS);
      const row = rows.find((r) => r.symbol === symbol);
      const weak = row === undefined || row.score + turnoverEdge < bestScore;
      const aged = batch.seq - (enteredAt.get(symbol) ?? batch.seq) >= MAX_HOLD_BARS;
      if (stopped || aged || (weak && !target.includes(symbol))) exits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (exits.length > 0) { pendingBuys = target; return exits.slice(0, state.hello.caps.max_orders_per_bar); }
    return buys(state, target, rows);
  },
});

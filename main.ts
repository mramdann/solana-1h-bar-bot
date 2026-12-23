import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// A small, deterministic long-only rotation model.  All decisions use closes that
// have already arrived in the current batch; fills therefore occur at the next open.
const LOOKBACK = 24;
const SHORT_LOOKBACK = 6;
const REBALANCE_EVERY = 4;
const MAX_HOLDINGS = 2;
const MAX_SLIPPAGE_BPS = 25;
const STOP_BPS = 250;
const TAKE_PROFIT_BPS = 300;
const MAX_HOLD_BARS = 8;

const closes = new Map<string, bigint[]>();
const entryPrice = new Map<string, bigint>();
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

function rsi(series: bigint[], bars: number): number {
  if (series.length <= bars) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = series.length - bars; i < series.length; i++) {
    const move = Math.log(Number(series[i]) / Number(series[i - 1]));
    if (move >= 0) gains += move;
    else losses -= move;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

function ranked(state: BarsState): { symbol: string; score: number; vol: number }[] {
  const out: { symbol: string; score: number; vol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = closes.get(symbol) ?? [];
    if (s.length <= SHORT_LOOKBACK + 1) continue;
    const current = s[s.length - 1];
    const previous = s[s.length - 2];
    const priorWindow = s.slice(-SHORT_LOOKBACK - 1, -1);
    const washoutHigh = priorWindow.reduce((a, b) => a > b ? a : b, 0n);
    const pullback = Math.log(Number(current) / Number(washoutHigh));
    const oneHour = Math.log(Number(current) / Number(previous));
    const oversold = rsi(s, SHORT_LOOKBACK) <= 40 || pullback <= -0.012;
    const stabilized = oneHour > 0;
    if (!oversold || !stabilized || pullback > -0.008) continue;
    // Prefer the deepest causal washouts, with a small reward for the current
    // green candle. No future bar or timestamp is used by this ranking.
    const score = (-pullback) * 0.8 + oneHour * 0.2;
    out.push({ symbol, score, vol: volatility(s) });
  }
  out.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  return out;
}

function buys(state: BarsState, symbols: readonly string[], rankedRows: readonly { symbol: string; vol: number }[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = caps.max_open_positions - state.positions.size;
  if (room <= 0) return [];
  const available = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, room);
  if (available.length === 0) return [];
  const rows = available.map((s) => rankedRows.find((r) => r.symbol === s)).filter((x): x is { symbol: string; vol: number } => x !== undefined);
  if (rows.length === 0) return [];
  const inverse = rows.map((r) => 1 / r.vol);
  const total = inverse.reduce((a, b) => a + b, 0);
  const cashBudget = (state.cash * 98n) / 100n;
  const weightCap = ((BigInt(caps.max_weight_bps) * state.equity) / BPS * 98n) / 100n;
  const orders: BuyInput[] = [];
  for (let i = 0; i < rows.length && orders.length < caps.max_orders_per_bar; i++) {
    const raw = BigInt(Math.max(1, Math.floor(Number(cashBudget) * inverse[i] / total)));
    const notional = raw < weightCap ? raw : weightCap;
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
    }
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        entryPrice.set(fill.symbol, BigInt(fill.price));
        enteredAt.set(fill.symbol, batch.seq);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        entryPrice.delete(fill.symbol);
        enteredAt.delete(fill.symbol);
      }
    }
    const rows = ranked(state);

    // Take profit and stop loss are checked every bar, rather than waiting for
    // the rotation clock. Both prices are known only from already-closed bars.
    const protectiveExits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const price = closes.get(symbol)?.at(-1) ?? 0n;
      const entry = entryPrice.get(symbol);
      if (entry === undefined || entry <= 0n) continue;
      const takeProfit = price * 10_000n >= entry * BigInt(10_000 + TAKE_PROFIT_BPS);
      const stop = price * 10_000n <= entry * BigInt(10_000 - STOP_BPS);
      if (takeProfit || stop) protectiveExits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (protectiveExits.length > 0) {
      pendingBuys = null;
      return protectiveExits.slice(0, state.hello.caps.max_orders_per_bar);
    }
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
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const row = rows.find((r) => r.symbol === symbol);
      const aged = batch.seq - (enteredAt.get(symbol) ?? batch.seq) >= MAX_HOLD_BARS;
      if (aged || (row === undefined && !target.includes(symbol))) exits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (exits.length > 0) { pendingBuys = target; return exits.slice(0, state.hello.caps.max_orders_per_bar); }
    return buys(state, target, rows);
  },
});

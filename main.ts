import { runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

// 8H Cross-Sectional Relative Washout Rider.
// Decisions use only closes already delivered in the current batch; orders fill
// at the next open under the replay protocol.
const LOOKBACK = 8;
const MAX_POS = 4;
const MAX_SLIPPAGE_BPS = 35;
const TAKE_PROFIT = 0.040;
const STOP_LOSS = -0.040;
const MAX_HOLD_BARS = 8;

const history = new Map<string, (bigint | null)[]>();
const entryPrice = new Map<string, bigint>();
const enteredAt = new Map<string, number>();

type Ranked = { symbol: string; relativeWashout: number; return8h: number };

function returns(state: BarsState): Map<string, number> {
  const result = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length <= LOOKBACK) continue;
    const now = closes[closes.length - 1];
    const then = closes[closes.length - 1 - LOOKBACK];
    if (typeof now !== 'bigint' || typeof then !== 'bigint' || now <= 0n || then <= 0n) continue;
    result.set(symbol, Number(now) / Number(then) - 1);
  }
  return result;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function candidates(state: BarsState): Ranked[] {
  const all = returns(state);
  if (all.size === 0) return [];
  const med = median([...all.values()]);
  const ranked: Ranked[] = [];
  for (const [symbol, return8h] of all) {
    if (state.positions.has(symbol)) continue;
    const relativeWashout = return8h - med;
    if (relativeWashout <= -0.015 && return8h <= -0.010) {
      ranked.push({ symbol, relativeWashout, return8h });
    }
  }
  ranked.sort((a, b) => a.relativeWashout - b.relativeWashout || a.symbol.localeCompare(b.symbol));
  return ranked;
}

function buys(state: BarsState, picks: readonly Ranked[]): BuyInput[] {
  const { fees } = state.hello;
  const slots = MAX_POS - state.positions.size;
  if (slots <= 0 || picks.length === 0) return [];

  const selected = picks.slice(0, slots);
  let remainingCash = state.cash;
  const orders: BuyInput[] = [];
  for (let i = 0; i < selected.length; i++) {
    const picksLeft = selected.length - i;
    const cashLimit = (remainingCash * 96n) / 100n / BigInt(picksLeft);
    const weightLimit = (state.equity * 2420n) / 10_000n;
    const notional = cashLimit < weightLimit ? cashLimit : weightLimit;
    if (notional < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({
      side: 'buy',
      symbol: selected[i].symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    remainingCash -= notional;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }

    // Account state has already incorporated these fills when this callback
    // runs. Store the actual execution price, then clear it after a sell.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        const price = BigInt(fill.price);
        entryPrice.set(fill.symbol, price > 0n ? price : (history.get(fill.symbol)?.at(-1) ?? 0n));
        enteredAt.set(fill.symbol, batch.seq);
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        entryPrice.delete(fill.symbol);
        enteredAt.delete(fill.symbol);
      }
    }

    // Exits always take priority over new entries on the same bar.
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const close = state.close(symbol);
      const entry = entryPrice.get(symbol);
      if (close === null || entry === undefined || entry <= 0n) continue;
      const returnSinceEntry = Number(close) / Number(entry) - 1;
      const takeProfit = returnSinceEntry >= TAKE_PROFIT;
      const stopLoss = returnSinceEntry <= STOP_LOSS;
      const aged = batch.seq - (enteredAt.get(symbol) ?? batch.seq) >= MAX_HOLD_BARS;
      if (takeProfit || stopLoss || aged) {
        exits.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (exits.length > 0) return exits.slice(0, state.hello.caps.max_orders_per_bar);

    if (batch.seq < LOOKBACK) return [];
    return buys(state, candidates(state));
  },
});

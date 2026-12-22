// Solana 1H bar paper-trading bot (agent-fun/bars-replay/v1).
//
// Strategy in one line: keep a small deep-liquidity core from the first bar,
// then every 12 bars set total exposure and pick four names by market breadth:
// chase 12h momentum when breadth is rising, stay light in a moderate slide,
// and buy the most oversold names only after a deep (>=6% / 24h) washout.
// Rebalancing only when a position is at least 2.5% of equity away from its
// target keeps turnover (fees + pool impact) low. Fully deterministic:
// no clock, no randomness, no network, ties broken by symbol name.

import * as readline from "node:readline";

type SymbolInfo = { symbol: string; priceScale: number; qtyScale: number };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const CORE_FRACTION = 0.2;
const CORE_WEIGHTS: Record<string, number> = { SOL: 0.4, WETH: 0.35, JITOSOL: 0.25 };
const REBALANCE_EVERY = 12;
const TOP_K = 4;
const MAX_SINGLE_WEIGHT = 0.24;
const DRIFT_BAND = 0.025;
const MAX_SLIPPAGE_BPS = 400;

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let orderCounter = 0;
const closeHistory = new Map<string, number[]>();

function nextClientId(): string {
  orderCounter += 1;
  return "o" + orderCounter;
}

function retOver(symbol: string, bars: number): number {
  const hist = closeHistory.get(symbol) ?? [];
  if (hist.length < 2) return 0;
  const look = Math.min(bars, hist.length - 1);
  const past = hist[hist.length - 1 - look];
  const now = hist[hist.length - 1];
  if (past <= 0) return 0;
  return now / past - 1;
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// Decide target weights (fraction of equity) for this bar, or null to hold.
function targetWeights(tradableSeq: number): Map<string, number> | null {
  if (tradableSeq === 0) {
    const core = new Map<string, number>();
    for (const info of symbols) {
      const w = CORE_WEIGHTS[info.symbol];
      if (w) core.set(info.symbol, CORE_FRACTION * w);
    }
    return core.size > 0 ? core : null;
  }
  if (tradableSeq < 6 || tradableSeq % REBALANCE_EVERY !== 0) return null;

  const names = symbols.map((s) => s.symbol);
  const r3 = new Map(names.map((n) => [n, retOver(n, 3)]));
  const r12 = new Map(names.map((n) => [n, retOver(n, 12)]));
  const r24 = new Map(names.map((n) => [n, retOver(n, 24)]));
  const breadth12 = mean(names.map((n) => r12.get(n) ?? 0));
  const breadth24 = mean(names.map((n) => r24.get(n) ?? 0));

  let exposure: number;
  let score: Map<string, number>;
  if (breadth12 > 0.01) {
    // Rising tape: be nearly fully invested in the strongest names.
    exposure = 0.92;
    score = new Map(names.map((n) => [n, (r12.get(n) ?? 0) - 0.3 * (r24.get(n) ?? 0)]));
  } else if (breadth12 > -0.01) {
    // Flat tape: half invested, blend short momentum with 24h mean reversion.
    exposure = 0.55;
    score = new Map(names.map((n) => [n, 0.5 * (r12.get(n) ?? 0) - 0.5 * (r24.get(n) ?? 0)]));
  } else if (breadth24 < -0.06 || breadth12 < -0.05) {
    // Deep washout: dip-buy the most oversold names, favouring early stabilisers.
    exposure = 0.8;
    score = new Map(names.map((n) => [n, -(r24.get(n) ?? 0) + 0.5 * (r3.get(n) ?? 0)]));
  } else {
    // Moderate slide, not yet washed out: stay light.
    exposure = 0.2;
    score = new Map(names.map((n) => [n, -(r24.get(n) ?? 0) + 0.5 * (r12.get(n) ?? 0)]));
  }

  const ranked = [...names].sort((a, b) => {
    const diff = (score.get(b) ?? 0) - (score.get(a) ?? 0);
    return diff !== 0 ? diff : a < b ? -1 : 1;
  });
  const chosen = ranked.slice(0, Math.min(TOP_K, ranked.length));
  const weight = Math.min(MAX_SINGLE_WEIGHT, exposure / chosen.length);
  return new Map(chosen.map((n) => [n, weight]));
}

function ordersForBatch(batch: any): Order[] {
  for (const bar of batch.bars ?? []) {
    const info = symbols.find((s) => s.symbol === bar.symbol);
    if (!info) continue;
    const price = Number(bar.c) / 10 ** info.priceScale;
    const hist = closeHistory.get(bar.symbol) ?? [];
    hist.push(price);
    closeHistory.set(bar.symbol, hist);
  }

  const seq: number = batch.seq;
  if (seq < warmupBars) return [];
  const targets = targetWeights(seq - warmupBars);
  if (!targets) return [];

  const equity = Number(batch.account.equity_quote_units) / 10 ** quoteScale;
  const cash = Number(batch.account.cash_quote_units) / 10 ** quoteScale;
  if (equity <= 0) return [];

  const heldQty = new Map<string, number>();
  const heldValue = new Map<string, number>();
  for (const pos of batch.account.positions ?? []) {
    const info = symbols.find((s) => s.symbol === pos.symbol);
    const hist = closeHistory.get(pos.symbol) ?? [];
    const price = hist.length > 0 ? hist[hist.length - 1] : 0;
    const qty = Number(pos.qty);
    heldQty.set(pos.symbol, qty);
    heldValue.set(
      pos.symbol,
      info ? (qty / 10 ** info.qtyScale) * price : 0,
    );
  }

  const band = Math.max(40, DRIFT_BAND * equity);
  const sells: Order[] = [];
  const buys: Order[] = [];
  let cashLeft = cash;

  // Sells first in the reply; note sale proceeds cannot fund same-bar buys,
  // so buys are sized against cash on hand only.
  for (const info of symbols) {
    const current = heldValue.get(info.symbol) ?? 0;
    const target = (targets.get(info.symbol) ?? 0) * equity;
    const delta = target - current;
    if (delta < -band && current > 0) {
      const qty = heldQty.get(info.symbol) ?? 0;
      const sellQty = Math.min(qty, Math.floor((qty * -delta) / current));
      if (sellQty > 0) {
        sells.push({
          side: "sell",
          client_id: nextClientId(),
          symbol: info.symbol,
          qty: String(sellQty),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  for (const info of symbols) {
    const current = heldValue.get(info.symbol) ?? 0;
    const target = (targets.get(info.symbol) ?? 0) * equity;
    const delta = target - current;
    if (delta > band) {
      const spend = Math.min(delta, cashLeft);
      if (spend >= 1) {
        cashLeft -= spend;
        buys.push({
          side: "buy",
          client_id: nextClientId(),
          symbol: info.symbol,
          notional_quote_units: String(Math.floor(spend * 10 ** quoteScale)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }
  return [...sells, ...buys].slice(0, 16);
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    symbols = (msg.symbols ?? []).map((s: any) => ({
      symbol: s.symbol,
      priceScale: s.price_scale,
      qtyScale: s.qty_scale,
    }));
    quoteScale = msg.capital?.quote_scale ?? 6;
    warmupBars = msg.warmup_bars ?? 0;
  } else if (msg.type === "batch") {
    const orders = ordersForBatch(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  } else if (msg.type === "done") {
    break;
  }
}

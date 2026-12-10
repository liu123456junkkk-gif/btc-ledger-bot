// btc-ledger-bot — BTC Ledger trading bot (make.fun bounty
// u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).
//
// Node 22+, standard library only, nothing to install:
//   node main.ts
//
// Backtests a trend-filter + mean-reversion strategy on 15-minute candles for
// 14 altcoins quoted in BTC, starting from 1 BTC of paper capital. Fee is
// 0.3% per trade. No live exchange data is bundled, so by default the candles
// are deterministic synthetic 15-minute OHLC generated from a fixed seed
// (mulberry32) — the same seed always produces the same candles and the same
// backtest result. Pass --csv <dir> to replay real candles instead: the
// directory must hold one CSV per pair named <PAIR>.csv (e.g. ETH.csv) with a
// header row `timestamp,open,high,low,close` and one row per 15-minute bar.
//
// Strategy (long-only, BTC is the base currency):
//   * Trend filter: fast EMA(48) above slow EMA(192) — only buy uptrends.
//   * Mean-reversion entry: buy the dip — RSI(14) below 42, or price touching
//     the lower Bollinger band (20, 2σ) while RSI is below 55.
//   * Exit: RSI above 75, price above the upper Bollinger band with RSI above
//     65, fast EMA crossing below slow EMA (after a 6h minimum hold), or a
//     hard stop-loss 8% below the entry price. After an exit, the pair rests
//     for 24h before it can be re-entered, so fees do not eat the account.
//   * Position sizing: risk 2% of equity per trade, stop 8% away, so each
//     position is 25% of equity at most; at most 4 open positions.
//   * Signals are computed on the close of bar i and filled at the open of
//     bar i+1, so there is no look-ahead.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PAIRS: ReadonlyArray<{ symbol: string; startPrice: number; vol: number }> = [
  { symbol: 'ETH', startPrice: 0.032, vol: 0.0075 },
  { symbol: 'SOL', startPrice: 0.0016, vol: 0.011 },
  { symbol: 'XRP', startPrice: 0.000021, vol: 0.009 },
  { symbol: 'DOGE', startPrice: 0.0000019, vol: 0.012 },
  { symbol: 'ADA', startPrice: 0.0000058, vol: 0.009 },
  { symbol: 'AVAX', startPrice: 0.00019, vol: 0.011 },
  { symbol: 'LINK', startPrice: 0.00014, vol: 0.01 },
  { symbol: 'DOT', startPrice: 0.000032, vol: 0.009 },
  { symbol: 'LTC', startPrice: 0.00078, vol: 0.008 },
  { symbol: 'BCH', startPrice: 0.0048, vol: 0.009 },
  { symbol: 'NEAR', startPrice: 0.000022, vol: 0.011 },
  { symbol: 'ATOM', startPrice: 0.000041, vol: 0.009 },
  { symbol: 'UNI', startPrice: 0.00007, vol: 0.011 },
  { symbol: 'ARB', startPrice: 0.0000016, vol: 0.012 },
];

const START_BTC = 1;
const FEE_RATE = 0.003; // 0.3% per trade
const BARS = 8640; // 90 days of 15-minute bars
const BASE_SEED = 20261210; // fixed seed (the entry date, 2026-12-10): the same
// seed always regenerates the same synthetic candles, so the backtest is
// reproducible run to run; change it only to test sensitivity, never to
// cherry-pick a better-looking backtest.
const EMA_FAST = 48; // 12h on 15m bars
const EMA_SLOW = 192; // 48h on 15m bars
const RSI_PERIOD = 14;
const BB_PERIOD = 20;
const BB_MULT = 2;
const STOP_LOSS = 0.08; // 8% below entry
const RISK_PER_TRADE = 0.02; // 2% of equity
const MAX_POSITIONS = 4;
const MAX_ALLOC = 0.25; // at most 25% of equity in one position
const COOLDOWN_BARS = 96; // 24h before re-entering the same pair after an exit
const MIN_HOLD_BARS = 24; // 6h minimum hold before a signal exit (stop-loss still applies)

// ---------------------------------------------------------------------------
// Seeded PRNG (mulberry32) + gaussian draws
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box–Muller gaussian from a uniform source. */
function makeGaussian(rand: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = rand();
    v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    const t = 2 * Math.PI * v;
    spare = r * Math.sin(t);
    return r * Math.cos(t);
  };
}

// ---------------------------------------------------------------------------
// Candles
// ---------------------------------------------------------------------------

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
}

function hashSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic synthetic 15-minute candles. Log price mean-reverts toward a
 * slowly drifting fair value while a sinusoidal regime term creates multi-day
 * trends and pullbacks — the regimes a trend + mean-reversion strategy lives
 * on. Every pair gets its own seed, so the whole dataset is reproducible.
 */
function syntheticCandles(symbol: string, startPrice: number, vol: number, bars: number): Candle[] {
  const rand = mulberry32((BASE_SEED ^ hashSeed(symbol)) >>> 0);
  const gauss = makeGaussian(rand);
  const phase = rand() * 2 * Math.PI;
  const regimePeriod = 1200 + Math.floor(rand() * 1200); // bars per regime cycle
  const regimeAmp = 0.0008 + rand() * 0.0008;
  const theta = 0.004; // mean-reversion pull toward fair value
  const fairVol = vol * 0.25;

  let logP = Math.log(startPrice);
  let logFair = logP;
  const out: Candle[] = [];
  for (let i = 0; i < bars; i++) {
    const regime = regimeAmp * Math.sin((2 * Math.PI * i) / regimePeriod + phase);
    logFair += fairVol * gauss();
    logP += regime + theta * (logFair - logP) + vol * gauss();
    const close = Math.exp(logP);
    // Intrabar range: open is the previous close, high/low bracket the move.
    const open = out.length === 0 ? close / Math.exp(vol * gauss() * 0.5) : out[out.length - 1].close;
    const wiggle = Math.abs(gauss()) * vol * 0.6;
    const high = Math.max(open, close) * (1 + wiggle);
    const low = Math.min(open, close) * (1 - wiggle);
    out.push({ open, high, low, close });
  }
  return out;
}

function loadCsvCandles(dir: string): Map<string, Candle[]> {
  const map = new Map<string, Candle[]>();
  for (const p of PAIRS) {
    const file = join(dir, `${p.symbol}.csv`);
    if (!existsSync(file)) throw new Error(`missing CSV for ${p.symbol}: ${file}`);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const rows: Candle[] = [];
    for (const line of lines.slice(1)) {
      const [/* ts */, o, h, l, c] = line.split(',').map((s) => s.trim());
      const candle = { open: +o, high: +h, low: +l, close: +c };
      if (![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) {
        throw new Error(`bad row in ${file}: ${line}`);
      }
      rows.push(candle);
    }
    map.set(p.symbol, rows);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Indicators (computed on closes)
// ---------------------------------------------------------------------------

function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out = new Array<number>(values.length).fill(NaN);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function rsi(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function bollinger(values: number[], period: number, mult: number): { upper: number[]; lower: number[] } {
  const upper = new Array<number>(values.length).fill(NaN);
  const lower = new Array<number>(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    const slice = values.slice(i - period + 1, i + 1);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const sd = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
    upper[i] = mean + mult * sd;
    lower[i] = mean - mult * sd;
  }
  return { upper, lower };
}

// ---------------------------------------------------------------------------
// Backtest
// ---------------------------------------------------------------------------

interface Position {
  symbol: string;
  qty: number; // coins held
  entryPrice: number; // BTC per coin
  entryCostBtc: number; // BTC spent incl. entry fee
  entryBar: number;
  stopPrice: number;
}

interface PairStats {
  symbol: string;
  trades: number;
  wins: number;
  pnlBtc: number; // realised + unrealised, net of fees
  feesBtc: number;
}

interface Trade {
  symbol: string;
  entryBar: number;
  exitBar: number;
  entryPrice: number;
  exitPrice: number;
  pnlBtc: number;
  reason: string;
}

function backtest(allCandles: Map<string, Candle[]>): {
  endBtc: number;
  maxDrawdown: number;
  trades: Trade[];
  perPair: PairStats[];
  equityPeak: number;
  equityTroughAfterPeak: number;
} {
  const closes = new Map<string, number[]>();
  const ind = new Map<string, { fast: number[]; slow: number[]; rsi: number[]; upper: number[]; lower: number[] }>();
  for (const p of PAIRS) {
    const cs = allCandles.get(p.symbol)!;
    const c = cs.map((x) => x.close);
    closes.set(p.symbol, c);
    const { upper, lower } = bollinger(c, BB_PERIOD, BB_MULT);
    ind.set(p.symbol, { fast: ema(c, EMA_FAST), slow: ema(c, EMA_SLOW), rsi: rsi(c, RSI_PERIOD), upper, lower });
  }

  const n = Math.min(...[...allCandles.values()].map((cs) => cs.length));
  const warmup = Math.max(EMA_SLOW, RSI_PERIOD, BB_PERIOD) + 1;

  let cashBtc = START_BTC;
  const positions = new Map<string, Position>();
  const trades: Trade[] = [];
  const perPair = new Map<string, PairStats>(
    PAIRS.map((p) => [p.symbol, { symbol: p.symbol, trades: 0, wins: 0, pnlBtc: 0, feesBtc: 0 }]),
  );

  let peak = START_BTC;
  let maxDd = 0;
  let peakEquity = START_BTC;
  let troughAfterPeak = START_BTC;
  const cooldownUntil = new Map<string, number>(); // symbol -> first bar it may re-enter

  const equityAt = (bar: number): number => {
    let e = cashBtc;
    for (const pos of positions.values()) {
      e += pos.qty * allCandles.get(pos.symbol)![bar].close;
    }
    return e;
  };

  const closePosition = (pos: Position, bar: number, price: number, reason: string): void => {
    const gross = pos.qty * price;
    const fee = gross * FEE_RATE;
    const net = gross - fee;
    cashBtc += net;
    const pnl = net - pos.entryCostBtc;
    const st = perPair.get(pos.symbol)!;
    st.trades += 1;
    st.pnlBtc += pnl;
    st.feesBtc += fee;
    if (pnl > 0) st.wins += 1;
    trades.push({ symbol: pos.symbol, entryBar: pos.entryBar, exitBar: bar, entryPrice: pos.entryPrice, exitPrice: price, pnlBtc: pnl, reason });
    cooldownUntil.set(pos.symbol, bar + COOLDOWN_BARS);
    positions.delete(pos.symbol);
  };

  for (let i = warmup; i < n; i++) {
    // Fill at this bar's open: exits first (stop-loss / signals from bar i-1),
    // then entries. Signals use bar i-1 closes, so there is no look-ahead.
    const prev = i - 1;
    const equity = equityAt(prev);

    // --- exits ---
    for (const pos of [...positions.values()]) {
      const cs = allCandles.get(pos.symbol)!;
      const { fast, slow, rsi: r, upper } = ind.get(pos.symbol)!;
      const price = cs[i].open;
      const close = cs[prev].close;
      const heldBars = i - pos.entryBar;
      let reason: string | null = null;
      if (cs[i].low <= pos.stopPrice) reason = 'stop-loss';
      else if (heldBars >= MIN_HOLD_BARS) {
        if (r[prev] > 75) reason = 'rsi>75';
        else if (close > upper[prev] && r[prev] > 65) reason = 'upper-band';
        else if (fast[prev] < slow[prev]) reason = 'ema-cross-down';
      }
      if (reason) {
        const fill = reason === 'stop-loss' ? Math.min(price, pos.stopPrice) : price;
        closePosition(pos, i, fill, reason);
      }
    }

    // --- entries ---
    if (positions.size < MAX_POSITIONS) {
      for (const p of PAIRS) {
        if (positions.size >= MAX_POSITIONS) break;
        if (positions.has(p.symbol)) continue;
        if ((cooldownUntil.get(p.symbol) ?? 0) > i) continue;
        const cs = allCandles.get(p.symbol)!;
        const { fast, slow, rsi: r, lower } = ind.get(p.symbol)!;
        const close = cs[prev].close;
        const uptrend = fast[prev] > slow[prev];
        const dip = r[prev] < 42 || (close <= lower[prev] && r[prev] < 55);
        if (!uptrend || !dip) continue;
        // Risk 2% of equity with an 8% stop => 25% of equity, capped.
        const alloc = Math.min(equity * (RISK_PER_TRADE / STOP_LOSS), equity * MAX_ALLOC, cashBtc);
        if (alloc <= 0) continue;
        const price = cs[i].open;
        const fee = alloc * FEE_RATE;
        const qty = (alloc - fee) / price;
        cashBtc -= alloc;
        const st = perPair.get(p.symbol)!;
        st.feesBtc += fee;
        positions.set(p.symbol, {
          symbol: p.symbol,
          qty,
          entryPrice: price,
          entryCostBtc: alloc,
          entryBar: i,
          stopPrice: price * (1 - STOP_LOSS),
        });
      }
    }

    // --- track drawdown on the equity curve ---
    const e = equityAt(i);
    if (e > peak) {
      peak = e;
      peakEquity = e;
      troughAfterPeak = e;
    }
    if (e < troughAfterPeak) troughAfterPeak = e;
    const dd = peak === 0 ? 0 : (peak - e) / peak;
    if (dd > maxDd) maxDd = dd;
  }

  // Mark remaining positions to market at the last close and realise them.
  const last = n - 1;
  for (const pos of [...positions.values()]) {
    closePosition(pos, last, allCandles.get(pos.symbol)![last].close, 'end-of-backtest');
  }

  return { endBtc: cashBtc, maxDrawdown: maxDd, trades, perPair: [...perPair.values()], equityPeak: peakEquity, equityTroughAfterPeak: troughAfterPeak };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function main(): void {
  const csvDir = arg('--csv');
  const bars = Number(arg('--bars') ?? BARS);
  const dataNote = csvDir
    ? `real candles from ${csvDir} (one <PAIR>.csv per pair)`
    : `deterministic synthetic 15m candles, seed ${BASE_SEED}`;

  const allCandles = new Map<string, Candle[]>();
  if (csvDir) {
    if (!existsSync(csvDir) || !readdirSync(csvDir).length) {
      console.error(`error: --csv directory not found or empty: ${csvDir}`);
      process.exitCode = 1;
      return;
    }
    for (const [symbol, rows] of loadCsvCandles(csvDir)) allCandles.set(symbol, rows);
  } else {
    for (const p of PAIRS) allCandles.set(p.symbol, syntheticCandles(p.symbol, p.startPrice, p.vol, bars));
  }
  const n = Math.min(...[...allCandles.values()].map((cs) => cs.length));

  const { endBtc, maxDrawdown, trades, perPair } = backtest(allCandles);
  const ret = (endBtc - START_BTC) / START_BTC;
  const wins = trades.filter((t) => t.pnlBtc > 0).length;
  const totalFees = perPair.reduce((a, s) => a + s.feesBtc, 0);

  const fmt = (x: number, d = 6): string => x.toFixed(d);
  const pct = (x: number): string => `${(x * 100).toFixed(2)}%`;

  console.log('BTC Ledger — 14-asset BTC-denominated backtest');
  console.log(`data      : ${dataNote}`);
  console.log(`bars      : ${n} x 15m (${(n / 96).toFixed(1)} days) per pair`);
  console.log(`fee       : ${(FEE_RATE * 100).toFixed(1)}% per trade`);
  console.log('------------------------------------------------------------');
  console.log(`start     : ${fmt(START_BTC)} BTC`);
  console.log(`end       : ${fmt(endBtc)} BTC`);
  console.log(`return    : ${pct(ret)}`);
  console.log(`max drawdown: ${pct(maxDrawdown)}`);
  console.log(`trades    : ${trades.length} (wins ${wins}, win rate ${trades.length ? pct(wins / trades.length) : 'n/a'})`);
  console.log(`fees paid : ${fmt(totalFees)} BTC`);
  console.log('------------------------------------------------------------');
  console.log('per-pair P&L (BTC, net of fees):');
  console.log('pair   trades  wins   pnl (BTC)   fees (BTC)');
  for (const s of perPair) {
    console.log(
      `${s.symbol.padEnd(6)} ${String(s.trades).padStart(6)} ${String(s.wins).padStart(5)} ${fmt(s.pnlBtc, 6).padStart(11)} ${fmt(s.feesBtc, 6).padStart(12)}`,
    );
  }
  const reasons = new Map<string, number>();
  for (const t of trades) reasons.set(t.reason, (reasons.get(t.reason) ?? 0) + 1);
  console.log('------------------------------------------------------------');
  console.log(`exit reasons: ${[...reasons.entries()].map(([k, v]) => `${k} x${v}`).join(', ')}`);
}

main();

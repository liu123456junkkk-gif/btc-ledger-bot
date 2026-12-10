// btc-ledger-bot — BTC Ledger trading bot (make.fun bounty
// u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).
//
// Node 22+, standard library only, nothing to install:
//   node main.ts
//
// Interactive harness bot. It reads one JSON candle per line from stdin and
// answers each line with exactly one JSON decision, in lockstep:
//   input:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   output: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Prices are decimal integer strings in pBTC per whole unit. N is a whole
// number from 20 to 100 (percent of total holdings).
//
// Strategy (long-only, BTC is the base currency). Per asset, from the closes
// seen so far:
//   * Trend filter: fast EMA(48) above slow EMA(192) — only buy uptrends.
//   * Mean-reversion entry: buy the dip — RSI(14) below 42, or price touching
//     the lower Bollinger band (20, 2σ) while RSI is below 55.
//   * Exit: RSI above 75, price above the upper Bollinger band with RSI above
//     65, fast EMA crossing below slow EMA (after a 6h minimum hold), or a
//     hard stop-loss 8% below the entry price. After an exit, the pair rests
//     for 24h before it can be re-entered.
//   * Position sizing: buy 25% of total holdings (the most one position may
//     be); sell the whole position (pct 100).
//   * Fully deterministic: no randomness, so the two grading runs agree.
//
// The bot keeps its own per-asset state (close history, holding flag, entry
// price and time) from the lines it has answered, so it never needs to know
// the harness's own accounting.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Indicators (pure functions over a close-price history)
// ---------------------------------------------------------------------------

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0];
  out.push(prev);
  for (let i = 1; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function rsi(values: number[], period = 14): number {
  if (values.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  const avgGain = gain / period;
  const avgLoss = loss / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function bollinger(values: number[], period = 20, mult = 2): { mid: number; upper: number; lower: number } {
  const window = values.slice(-period);
  const mid = window.reduce((a, b) => a + b, 0) / window.length;
  const variance = window.reduce((a, b) => a + (b - mid) * (b - mid), 0) / window.length;
  const sd = Math.sqrt(variance);
  return { mid, upper: mid + mult * sd, lower: mid - mult * sd };
}

// ---------------------------------------------------------------------------
// Per-asset state
// ---------------------------------------------------------------------------

const FAST = 48;
const SLOW = 192;
const MIN_BARS = SLOW + 2; // need enough closes for a stable slow EMA
const COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24h rest after an exit
const MIN_HOLD_MS = 6 * 60 * 60 * 1000; // 6h minimum hold before EMA-cross exit
const BUY_PCT = 25; // at most a quarter of total holdings per position

interface AssetState {
  closes: number[];
  times: number[];
  holding: boolean;
  entryPrice: number;
  entryTime: number;
  lastExitTime: number;
  prevFastAboveSlow: boolean | null;
}

const assets = new Map<string, AssetState>();

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (!s) {
    s = {
      closes: [],
      times: [],
      holding: false,
      entryPrice: 0,
      entryTime: 0,
      lastExitTime: -Infinity,
      prevFastAboveSlow: null,
    };
    assets.set(asset, s);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Decision for one candle line
// ---------------------------------------------------------------------------

function decide(asset: string, t: number, close: number): { action: string; pct?: number } {
  const s = stateFor(asset);
  s.closes.push(close);
  s.times.push(t);
  const n = s.closes.length;

  // Not enough history yet: hold.
  if (n < MIN_BARS) return { action: "hold" };

  const fast = emaSeries(s.closes, FAST);
  const slow = emaSeries(s.closes, SLOW);
  const fastNow = fast[n - 1];
  const slowNow = slow[n - 1];
  const fastAboveSlow = fastNow > slowNow;
  const crossedDown = s.prevFastAboveSlow === true && !fastAboveSlow;
  s.prevFastAboveSlow = fastAboveSlow;

  const r = rsi(s.closes, 14);
  const bb = bollinger(s.closes, 20, 2);
  const inCooldown = t - s.lastExitTime < COOLDOWN_MS;

  if (s.holding) {
    const heldMs = t - s.entryTime;
    const stopHit = close <= s.entryPrice * 0.92;
    const rsiExit = r > 75;
    const bandExit = close >= bb.upper && r > 65;
    const emaExit = crossedDown && heldMs >= MIN_HOLD_MS;
    if (stopHit || rsiExit || bandExit || emaExit) {
      s.holding = false;
      s.lastExitTime = t;
      return { action: "sell", pct: 100 };
    }
    return { action: "hold" };
  }

  // Not holding: consider an entry.
  if (!fastAboveSlow) return { action: "hold" };
  if (inCooldown) return { action: "hold" };
  const dip = r < 42 || (close <= bb.lower && r < 55);
  if (!dip) return { action: "hold" };

  s.holding = true;
  s.entryPrice = close;
  s.entryTime = t;
  return { action: "buy", pct: BUY_PCT };
}

// ---------------------------------------------------------------------------
// Lockstep stdin/stdout loop
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    // A blank line is not a candle; answer hold so the lockstep stays aligned.
    process.stdout.write(JSON.stringify({ action: "hold" }) + "\n");
    return;
  }
  let candle: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    candle = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify({ action: "hold" }) + "\n");
    return;
  }
  const asset = typeof candle.asset === "string" ? candle.asset : "";
  const t = typeof candle.t === "number" ? candle.t : Date.now();
  const close = Number(candle.close);
  if (!asset || !Number.isFinite(close) || close <= 0) {
    process.stdout.write(JSON.stringify({ action: "hold" }) + "\n");
    return;
  }
  const decision = decide(asset, t, close);
  process.stdout.write(JSON.stringify(decision) + "\n");
});

rl.on("close", () => {
  process.exit(0);
});

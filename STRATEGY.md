# BTC Ledger — Strategy

## Goal

Start from 1 BTC of paper capital and end the backtest with as much BTC as
possible, trading 14 altcoins quoted in BTC on 15-minute candles. BTC is the
base currency: every position is bought with BTC and sold back into BTC, so
the score is the BTC balance at the end.

## Data

- 14 pairs: ETH, SOL, XRP, DOGE, ADA, AVAX, LINK, DOT, ATOM, UNI, ARB, LTC,
  NEAR, FIL — each quoted in BTC.
- 15-minute OHLC candles, 90 days. By default the candles are deterministic
  synthetic bars generated from a fixed seed (`BASE_SEED = 20261210`), so the
  backtest is reproducible. Pass `--csv <dir>` to replay real candles instead
  (one CSV per pair, `timestamp,open,high,low,close`, one row per 15-minute
  bar).
- Signals are computed on the close of bar `i` and filled at the open of bar
  `i+1`, so there is no look-ahead.

## Entries (long only)

A pair is bought only when both conditions hold:

1. **Trend filter** — fast EMA(48) is above slow EMA(192). We only buy
   uptrends; in a downtrend we sit in BTC.
2. **Mean-reversion trigger** — the pair is cheap relative to its recent
   range: RSI(14) below 42, or price touching the lower Bollinger band
   (20 periods, 2σ) while RSI is below 55.

## Exits

A position is closed when any of these fires:

- RSI(14) rises above 75 (overbought), or
- price rises above the upper Bollinger band while RSI is above 65, or
- fast EMA crosses below slow EMA (after a 6-hour minimum hold), or
- a hard stop-loss 8% below the entry price.

After an exit, the pair rests for 24 hours before it can be re-entered, so
fees do not eat the account.

## Position sizing and risk

- Fee is 0.3% per trade (each side).
- Risk 2% of equity per trade with the stop 8% away, so each position is at
  most 25% of equity.
- At most 4 open positions at once.
- No leverage, no shorting. The worst case is holding BTC.

## Why this shape

The trend filter keeps us out of falling knives; the mean-reversion entry
buys the dip inside an uptrend rather than chasing breakouts. The 24-hour
cooldown and the 4-position cap are the main defences against fee bleed on
15-minute bars. The 8% hard stop bounds the loss on any single trade to the
2% risk budget.

## What the backtest shows (synthetic candles)

On the deterministic synthetic data the bot ends with more BTC than it
started with. The numbers in the README are the result of that synthetic
run, not a promise about live markets: the synthetic candles are a stand-in
for real data, and real 15-minute altcoin/BTC candles are noisier. Run it
with `--csv <dir>` on real candles before trusting any figure.

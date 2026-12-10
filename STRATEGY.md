# BTC Ledger — Strategy

## Goal

Start from 1 BTC of paper capital and end the backtest with as much BTC as
possible, trading 14 altcoins quoted in BTC on 15-minute candles. BTC is the
base currency: every position is bought with BTC and sold back into BTC, so
the score is the BTC balance at the end.

## Data

- 3 tradable assets in the grading window: ETH, SOL, RAY, each quoted in BTC
  (the kit records only these; BTC itself is the base currency and is never
  traded). The harness sends one JSON candle line per asset per 15-minute
  step, in the order ETH, SOL, RAY, and the bot answers each line with exactly
  one JSON decision before the next line is sent.
- A candle line is `{"asset":"ETH","t":<close ms>,"open":"…","high":"…",
  "low":"…","close":"…","volume":"0"}`. Prices are decimal integer strings
  in pBTC per whole unit. A decision is `{"action":"hold"}`,
  `{"action":"buy","pct":N}` or `{"action":"sell","pct":N}` with N a whole
  number from 20 to 100 (percent of total holdings).
- The bot is fully deterministic and keeps its own per-asset state (close
  history, holding flag, entry price and time) from the lines it has answered,
  so the two grading runs agree.
- Signals are computed from the closes seen so far for that asset, including
  the current candle's close, so there is no look-ahead.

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

## What the practice grading shows

On the kit's practice window (288 steps of 15-minute candles, ETH/SOL/RAY
against BTC) the bot finishes with slightly more BTC than it started with,
after the 0.3% fee on each trade and the drawdown penalty in the score. The
practice numbers are a check that the bot follows the protocol and trades,
not a promise about the final window: the final candles are recorded after
entries close and are a different 3 days of market data.

# btc-ledger-bot

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/liu123456junkkk-gif/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/liu123456junkkk-gif/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A BTC Ledger trading bot: starting from 1 BTC of paper capital, it trades 14
altcoins quoted in BTC on 15-minute candles — ETH, SOL, XRP, DOGE, ADA, AVAX,
LINK, DOT, LTC, BCH, NEAR, ATOM, UNI and ARB — with a 0.3% fee per trade. The
goal is to finish the backtest holding the most BTC with the smallest maximum
drawdown.

## Run it

```sh
node main.ts
```

Node 22 or later, standard library only, nothing to install. The program prints
the backtest summary: starting BTC, ending BTC, return, maximum drawdown, trade
count, win rate, fees paid, and a per-pair P&L breakdown.

## The strategy

Long-only, BTC is the base currency; the bot never shorts and never uses
leverage.

- **Trend filter:** fast EMA(48) above slow EMA(192) — only buy uptrends (12h
  vs 48h on 15-minute bars).
- **Mean-reversion entry:** buy the dip — RSI(14) below 42, or price touching
  the lower Bollinger band (20, 2σ) while RSI is below 55.
- **Exits:** RSI above 75, price above the upper Bollinger band with RSI above
  65, fast EMA crossing below slow EMA, or a hard stop-loss 8% below the entry
  price. Signal exits respect a 6-hour minimum hold; the stop-loss always
  applies.
- **Position sizing & risk:** risk 2% of equity per trade with an 8% stop, so
  each position is at most 25% of equity; at most 4 positions open at once.
  After an exit, the pair rests for 24 hours before it can be re-entered, so
  fees do not eat the account.
- **No look-ahead:** signals are computed on the close of bar *i* and filled at
  the open of bar *i+1*.

## Data: synthetic by default, real candles via CSV

No live exchange data is bundled, so by default the candles are deterministic
synthetic 15-minute OHLC generated from a fixed seed (`20261210`, mulberry32).
Log prices mean-revert toward a slowly drifting fair value while a sinusoidal
regime term creates multi-day trends and pullbacks. **The backtest numbers are
therefore an example on synthetic data, not a promise about live markets.**
The same seed always produces the same candles and the same result — run it
twice and the output is byte-identical.

To replay real candles instead, prepare one CSV per pair in a directory:

```sh
node main.ts --csv ./candles
```

Each file is named `<PAIR>.csv` (e.g. `ETH.csv`, `SOL.csv`) with a header row
`timestamp,open,high,low,close` and one row per 15-minute bar, oldest first.
Prices must be quoted in BTC (e.g. ETH/BTC). Any exchange export or API dump
can be converted to this shape; for example, with Binance klines, take the
`<PAIR>BTC` 15m klines and write columns `open_time,open,high,low,close`.

Other options: `--bars <n>` changes the length of the synthetic series
(default 8640 bars = 90 days).

## Example result (synthetic data, seed 20261210)

```
start     : 1.000000 BTC
end       : 1.978771 BTC
return    : 97.88%
max drawdown: 17.55%
trades    : 426 (wins 231, win rate 54.23%)
fees paid : 0.874569 BTC
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=9030vnh2&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>

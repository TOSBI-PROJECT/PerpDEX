'use client';
import { useState } from 'react';
import { symbol, type Ticker } from '../lib/binance';
import type { Asset } from '../lib/config';
import { usd } from '../lib/money';

// [button, TradingView's code]
const INTERVALS = [['1m', '1'], ['5m', '5'], ['15m', '15'], ['1h', '60'], ['4h', '240'], ['1D', 'D']] as const;

export function Chart({ asset, ticker }: { asset: Asset; ticker?: Ticker }) {
  const [interval, setIntervalCode] = useState<(typeof INTERVALS)[number][1]>('60');
  // TradingView's widget as a plain iframe: none of their script runs in the page that holds the wallet
  const src = `https://s.tradingview.com/widgetembed/?${new URLSearchParams({
    symbol: `BINANCE:${symbol(asset)}`, interval, theme: 'dark', style: '1', locale: 'en', hide_top_toolbar: '1', saveimage: '0',
  })}`;

  return (
    <section className="panel chart">
      <div className="bar">
        <strong>Chart</strong>
        {INTERVALS.map(([name, code]) => (
          <button key={code} className="tf" aria-pressed={code === interval} onClick={() => setIntervalCode(code)}>
            {name}
          </button>
        ))}
        <span className="spacer" />
        <span>Candles</span>
      </div>
      <div className="charthead">
        <h2>{ticker ? usd(ticker.price, asset === 'XLM' ? 5 : 2) : '—'}</h2>
        {ticker && <span className={Number(ticker.change) < 0 ? 'red' : 'green'}>{Number(ticker.change) > 0 ? '+' : ''}{Number(ticker.change).toFixed(2)}%</span>}
        <span className="spacer" />
        <span className="sub">TradingView · Binance data</span>
      </div>
      <div className="candles"><iframe key={src} title="TradingView price chart" src={src} /></div>
    </section>
  );
}

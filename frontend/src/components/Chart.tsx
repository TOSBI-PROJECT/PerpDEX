'use client';
import { CandlestickSeries, createChart, type UTCTimestamp } from 'lightweight-charts';
import { useEffect, useRef, useState } from 'react';
import { REST, STREAM, symbol, type Ticker } from '../lib/binance';
import type { Asset } from '../lib/config';
import { format } from '../lib/money';

const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;

export function Chart({ asset, ticker }: { asset: Asset; ticker?: Ticker }) {
  const box = useRef<HTMLDivElement>(null);
  const [interval, setIntervalName] = useState<(typeof INTERVALS)[number]>('1h');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const precision = asset === 'XLM' ? 5 : 2;
    const chart = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: '#94a3b8' },
      grid: { vertLines: { color: '#233047' }, horzLines: { color: '#233047' } },
      timeScale: { timeVisible: true, borderColor: '#334155' },
      rightPriceScale: { borderColor: '#334155' },
    });
    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#22c55e', downColor: '#ef4444', wickUpColor: '#22c55e', wickDownColor: '#ef4444', borderVisible: false,
      priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision },
    });
    const candle = (time: number, open: string, high: string, low: string, close: string) => ({
      time: (time / 1000) as UTCTimestamp, open: Number(open), high: Number(high), low: Number(low), close: Number(close),
    });
    let socket: WebSocket | undefined;
    let stopped = false;
    setFailed(false);
    fetch(`${REST}/klines?symbol=${symbol(asset)}&interval=${interval}&limit=500`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`${res.status}`))))
      .then((rows: [number, string, string, string, string][]) => {
        if (stopped) return;
        series.setData(rows.map(([t, o, h, l, c]) => candle(t, o, h, l, c)));
        socket = new WebSocket(`${STREAM}/ws/${symbol(asset).toLowerCase()}@kline_${interval}`);
        socket.onmessage = (event) => {
          const { k } = JSON.parse(event.data);
          series.update(candle(k.t, k.o, k.h, k.l, k.c));
        };
      })
      .catch(() => { if (!stopped) setFailed(true); });
    return () => {
      stopped = true;
      socket?.close();
      chart.remove();
    };
  }, [asset, interval]);

  return (
    <section className="panel chart">
      <div className="bar">
        <strong>Chart</strong>
        {INTERVALS.map((name) => (
          <button key={name} className="tf" aria-pressed={name === interval} onClick={() => setIntervalName(name)}>
            {name === '1d' ? '1D' : name}
          </button>
        ))}
        <span className="spacer" />
        <span>Candles</span>
      </div>
      <div className="charthead">
        <h2>{ticker ? format(ticker.price, asset === 'XLM' ? 5 : 2) : '—'}</h2>
        {ticker && <span className={Number(ticker.change) < 0 ? 'red' : 'green'}>{Number(ticker.change) > 0 ? '+' : ''}{Number(ticker.change).toFixed(2)}%</span>}
        <span className="spacer" />
        <span className="sub">{failed ? 'Chart data unavailable' : 'Binance · reference price'}</span>
      </div>
      <div ref={box} className="candles" />
    </section>
  );
}

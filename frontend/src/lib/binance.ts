'use client';
import { useEffect, useState } from 'react';
import { ASSETS, type Asset } from './config';

// Display only. Orders fill at the oracle price, never at these.
export const STREAM = 'wss://data-stream.binance.vision';
export const symbol = (asset: Asset) => `${asset}USDT`;

export type Ticker = { price: bigint; change: string; volume: number; high: bigint; low: bigint };
export type Tickers = Partial<Record<Asset, Ticker>>;

export function useTickers(): Tickers {
  const [tickers, setTickers] = useState<Tickers>({});
  useEffect(() => {
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let stopped = false;
    const open = () => {
      const streams = ASSETS.map((asset) => `${symbol(asset).toLowerCase()}@ticker`).join('/');
      socket = new WebSocket(`${STREAM}/stream?streams=${streams}`);
      socket.onmessage = (event) => {
        const { data } = JSON.parse(event.data);
        const asset = ASSETS.find((a) => symbol(a) === data.s);
        if (!asset) return;
        const units = (text: string) => BigInt(Math.round(Number(text) * 1e7));
        const ticker = { price: units(data.c), change: data.P, volume: Number(data.q), high: units(data.h), low: units(data.l) };
        setTickers((all) => ({ ...all, [asset]: ticker }));
      };
      // a price that stopped moving must not look live
      socket.onclose = () => {
        setTickers({});
        if (!stopped) retry = setTimeout(open, 2_000);
      };
    };
    open();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket.close();
    };
  }, []);
  return tickers;
}

'use client';
import { useEffect, useState } from 'react';
import { ASSETS, type Asset } from './config';

// Display only. Orders fill at the oracle price, never at these.
export const REST = 'https://data-api.binance.vision/api/v3';
export const STREAM = 'wss://data-stream.binance.vision';
export const symbol = (asset: Asset) => `${asset}USDT`;

export type Ticker = { price: bigint; change: string; volume: number };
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
        const ticker = { price: BigInt(Math.round(Number(data.c) * 1e7)), change: data.P, volume: Number(data.q) };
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

import { API_URL, type Asset } from './config';
import type { Direction } from './money';

export type Market = { asset: Asset; price: string; price_time: string; long: string; short: string; side_cap: string };
export type Vault = { capital: string; reserved: string };
export type Pnl = Record<'d7' | 'd30' | 'd90' | 'd180' | 'd365' | 'all', string>;
export type Position = {
  id: string;
  trader: string;
  asset: Asset;
  direction: Direction;
  collateral: string;
  leverage: number;
  notional: string;
  entry_price: string;
  status: 'opened' | 'closed' | 'liquidated';
  close_reason: string | null;
  close_price: string | null;
  payout: string | null;
  take_profit: string | null;
  stop_loss: string | null;
  opened_at: string;
  closed_at: string | null;
  close_tx_hash: string | null;
};
export type PendingOrder = {
  id: string;
  asset: Asset;
  direction: Direction;
  collateral: string;
  leverage: number;
  limit_price: string;
  status: 'pending' | 'executed' | 'cancelled';
  placed_at: string;
};
export type Page<T = Position> = { items: T[]; next_cursor: string | null };

async function request<T>(path: string, init?: RequestInit, base = API_URL): Promise<T> {
  const res = await fetch(base + path, init);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `api answered ${res.status}`);
  return body as T;
}

export const getMarkets = () => request<Market[]>('/markets');
export const getVault = () => request<Vault>('/vault');
export const getPnl = (trader: string) => request<Pnl>(`/pnl?trader=${trader}`);
export const getPositions = (trader: string, options: { status?: 'opened'; cursor?: string } = {}) =>
  request<Page>(`/positions?${new URLSearchParams({ trader, ...options })}`);
export const getPendingOrders = (trader: string, cursor?: string) =>
  request<Page<PendingOrder>>(`/orders?${new URLSearchParams({ trader, status: 'pending', ...(cursor && { cursor }) })}`);
export const faucet = (address: string) =>
  request<{ hash: string }>('/faucet', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
  });
export const eventsUrl = (trader: string) => `${API_URL.replace(/^http/, 'ws')}/ws?trader=${trader}`;

// tosbi's pricer, reached through the rewrite in next.config.ts. Amounts in `quote` have 7 decimals.
export type Quote = {
  quote: { premium: string; fee: string; max_payout: string; p_start: string; p_end: string; expires_at: string };
  tx?: string; // unsigned buy_protection, absent when the contract would refuse it
  rejected?: { name: string };
};
// tosbi's vault, which pays the protections
export type ProtectionVault = {
  state: { capital: string; reserved: string; locked: string };
  exposure: Record<string, { long: string; short: string }>; // reserved payouts
};
export const getProtectionVault = () => request<ProtectionVault>('/api/state', undefined, '/tosbi');

// TOSBI's keeper logs each settlement it sends, keyed by protection id
// shortcut: the last 500 calls only, ask TOSBI per protection once there are more
export const getSettleTxs = async () => {
  const calls = await request<{ protection_id: number; outcome: string; tx_hash: string | null }[]>('/api/keeper/calls?limit=500', undefined, '/tosbi');
  return Object.fromEntries(calls.filter((c) => c.outcome === 'settled' && c.tx_hash).map((c) => [String(c.protection_id), c.tx_hash!]));
};

export const getQuote = (body: { trader: string; positionId: string; amount: string; duration: number; rangeBps: number }) =>
  request<Quote>('/api/quote', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, '/tosbi');

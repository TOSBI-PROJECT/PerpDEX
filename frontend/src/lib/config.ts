// Public testnet values, safe to ship to the browser.
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? 'https://soroban-testnet.stellar.org';
export const TRADING_ID = process.env.NEXT_PUBLIC_TRADING_ID ?? 'CDURJB5PFFLXFB6ZKEMJHV2RQLZIKB2LGBGO645QDREJBB63UKQL7HSC';
export const TOSBI_VAULT_ID = process.env.NEXT_PUBLIC_TOSBI_VAULT_ID ?? 'CALMXPG35NPERCSU3CAXJXKFC7MRRIRE6DJTKNJFC4ULS3S2QYKCDWGE';
export const TUSDC_ISSUER = 'GDOVFRRYEBASHQ5CU6WL37NJXV7TE2LREGQLN7RMEIIA2R3K7DUAZJNB';

export const ASSETS = ['XLM', 'BTC', 'ETH'] as const;
export type Asset = (typeof ASSETS)[number];

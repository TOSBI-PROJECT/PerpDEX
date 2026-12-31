import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiModule } from './api.module.js';

// The real Nest app over HTTP, on a real PostgreSQL schema of its own. The chain is faked.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_markets' });
const PRICES = { BTC: 600000000000n, ETH: 30000000000n, XLM: 2500000n };
const vaultBalances = vi.fn<() => Promise<[bigint, bigint]>>();
const price = vi.fn<(asset: 'BTC' | 'ETH' | 'XLM') => Promise<{ price: bigint; timestamp: number }>>();
const sideCap = vi.fn<() => Promise<bigint>>();
const unused = async (): Promise<never> => { throw new Error('unused'); };
let app: INestApplication;
let base: string;
let nextId = 1;

async function position(asset: string, direction: string, notional: string, status = 'opened') {
  await pool.query(
    `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
       entry_price, status, close_reason, opened_at)
     VALUES ($1, 'G', $2, $3, 1, 1, $4, 1, 1, $5, $6, now())`,
    [String(nextId++).padStart(64, '0'), asset, direction, notional, status, status === 'opened' ? null : 'manual'],
  );
}

beforeAll(async () => {
  const sql = ['0001_init', '0002_position_id_bigint']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_markets CASCADE; CREATE SCHEMA test_markets');
  await pool.query(sql);
});

afterAll(() => pool.end());

// A new app for every test, so that none starts with another's cache.
beforeEach(async () => {
  await pool.query('TRUNCATE positions CASCADE');
  price.mockReset().mockImplementation(async (asset) => ({ price: PRICES[asset], timestamp: 1_800_000_000 }));
  sideCap.mockReset().mockResolvedValue(1000000000000n);
  vi.useFakeTimers({ toFake: ['Date'] });
  app = await NestFactory.create(ApiModule.register(pool, { vaultBalances, price, sideCap, usdcBalance: unused, sendUsdc: unused }), { logger: false });
  await app.listen(0);
  base = await app.getUrl();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

async function markets() {
  const res = await fetch(`${base}/markets`);
  return { status: res.status, body: (await res.json()) as any };
}

function market(asset: 'BTC' | 'ETH' | 'XLM', long = '0', short = '0') {
  return {
    asset,
    price: String(PRICES[asset]),
    price_time: '2027-01-15T08:00:00.000Z',
    long,
    short,
    side_cap: '1000000000000',
  };
}

describe('GET /markets', () => {
  it('answers the three markets with the open notional of each side', async () => {
    await position('XLM', 'long', '1000000000');
    await position('XLM', 'long', '2000000000');
    await position('XLM', 'short', '500000000');
    await position('ETH', 'short', '700000000');
    await position('XLM', 'long', '9000000000', 'closed');

    expect(await markets()).toEqual({
      status: 200,
      body: [market('BTC'), market('ETH', '0', '700000000'), market('XLM', '3000000000', '500000000')],
    });
  });

  it('remembers the answer for 5 seconds', async () => {
    await markets();
    await position('XLM', 'long', '1000000000');
    vi.advanceTimersByTime(4_999);

    expect((await markets()).body[2].long).toBe('0');
    expect(price).toHaveBeenCalledTimes(3);
    expect(sideCap).toHaveBeenCalledTimes(1);
  });

  it('reads everything again after 5 seconds', async () => {
    await markets();
    await position('XLM', 'long', '1000000000');
    sideCap.mockResolvedValue(5n);
    vi.advanceTimersByTime(5_000);

    expect((await markets()).body[2]).toMatchObject({ long: '1000000000', side_cap: '5' });
  });

  it('reads the chain once for requests that arrive together', async () => {
    await Promise.all([markets(), markets()]);

    expect(sideCap).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when a price cannot be read, and tries again next time', async () => {
    price.mockRejectedValueOnce(new Error('No price for BTC'));

    expect(await markets()).toEqual({ status: 503, body: { error: 'rpc unavailable' } });
    expect((await markets()).status).toBe(200);
  });
});

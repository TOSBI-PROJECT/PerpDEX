import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiService } from './api.service.js';

// Real PostgreSQL. Tables live in their own schema, so dev data is never touched.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_api' });

beforeAll(async () => {
  const sql = ['0001_init', '0002_position_id_bigint']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_api CASCADE; CREATE SCHEMA test_api');
  await pool.query(sql);
});
beforeEach(() => pool.query('TRUNCATE orders, positions'));
afterAll(() => pool.end());

const service = new ApiService(pool, {
  vaultBalances: async () => [0n, 0n],
  price: async () => ({ price: 0n, timestamp: 0 }),
  sideCap: async () => 0n,
  usdcBalance: async () => 0n,
  sendUsdc: async () => '',
});

const id = (n: number) => String(n);

const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, second));

type PositionRow = { trader?: string; status?: 'opened' | 'closed'; openedAt?: Date };

async function position(n: number, row: PositionRow = {}) {
  const { trader = 'GA', status = 'opened', openedAt = at(n) } = row;
  await pool.query(
    `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
       entry_price, status, close_reason, opened_at)
     VALUES ($1, $2, 'XLM', 'long', 1000000000, 5, 5000000000, 1, 4400000, $3, $4, $5)`,
    [id(n), trader, status, status === 'closed' ? 'manual' : null, openedAt],
  );
}

const ids = (page: { items: { id: string }[] }) => page.items.map((item) => item.id);

describe('listPositions', () => {
  it('returns only the trader positions, newest first', async () => {
    await position(1);
    await position(2);
    await position(3, { trader: 'GB' });

    const page = await service.listPositions({ trader: 'GA' });

    expect(ids(page)).toEqual([id(2), id(1)]);
    expect(page.next_cursor).toBeNull();
  });

  it('returns rows with the column names, amounts as strings', async () => {
    await position(1);

    const { items } = await service.listPositions({ trader: 'GA' });

    expect(items[0]).toMatchObject({
      status: 'opened',
      collateral: '1000000000',
      leverage: 5,
      opened_at: at(1),
    });
  });

  it('filters by status', async () => {
    await position(1, { status: 'closed' });
    await position(2);

    const page = await service.listPositions({ trader: 'GA', status: 'closed' });

    expect(ids(page)).toEqual([id(1)]);
  });

  it('pages 50 rows at a time, without repeating or skipping any', async () => {
    // 1 and 2 share a time across the page boundary, so the id has to break the tie
    await position(1, { openedAt: at(2) });
    for (let n = 2; n <= 51; n++) await position(n);

    const first = await service.listPositions({ trader: 'GA' });
    expect(ids(first)).toEqual(Array.from({ length: 50 }, (_, i) => id(51 - i)));
    expect(first.next_cursor).toBe(id(2));

    await position(52); // arrives between the two requests

    const second = await service.listPositions({ trader: 'GA', cursor: first.next_cursor! });
    expect(ids(second)).toEqual([id(1)]);
    expect(second.next_cursor).toBeNull();
  });

  it('has no next_cursor when the last page is exactly full', async () => {
    for (let n = 1; n <= 50; n++) await position(n);

    const page = await service.listPositions({ trader: 'GA' });

    expect(page.next_cursor).toBeNull();
  });
});

async function order(n: number, row: { trader?: string; status?: 'pending' | 'cancelled'; placedAt?: Date } = {}) {
  const { trader = 'GA', status = 'pending', placedAt = at(n) } = row;
  await pool.query(
    `INSERT INTO orders (id, trader, asset, direction, collateral, leverage, limit_price, status, placed_at, updated_at)
     VALUES ($1, $2, 'XLM', 'long', 1000000000, 5, 4400000, $3, $4, $4)`,
    [n, trader, status, placedAt],
  );
}

describe('listOrders', () => {
  it('returns only the trader orders, newest first', async () => {
    await order(1);
    await order(2);
    await order(3, { trader: 'GB' });

    const page = await service.listOrders({ trader: 'GA' });

    expect(ids(page)).toEqual(['2', '1']);
    expect(page.next_cursor).toBeNull();
  });

  it('filters by status', async () => {
    await order(1, { status: 'cancelled' });
    await order(2);

    const page = await service.listOrders({ trader: 'GA', status: 'cancelled' });

    expect(ids(page)).toEqual(['1']);
  });

  it('pages 50 rows at a time by placed_at, then id', async () => {
    await order(1, { placedAt: at(2) });
    for (let n = 2; n <= 51; n++) await order(n);

    const first = await service.listOrders({ trader: 'GA' });
    expect(first.items).toHaveLength(50);
    expect(first.next_cursor).toBe('2');

    const second = await service.listOrders({ trader: 'GA', cursor: first.next_cursor! });
    expect(ids(second)).toEqual(['1']);
    expect(second.next_cursor).toBeNull();
  });
});

describe('realizedPnl', () => {
  // collateral 100, notional 500, so the open fee is 0.5 (all in 7 decimals)
  async function closed(n: number, payout: number, daysAgo: number, trader = 'GA', notional = 5000000000) {
    await pool.query(
      `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
         entry_price, status, close_reason, payout, opened_at, closed_at)
       VALUES ($1, $2, 'XLM', 'long', 1000000000, 5, $3, 1, 4400000, 'closed', 'manual', $4,
         now() - make_interval(days => $5), now() - make_interval(days => $5))`,
      [id(n), trader, notional, payout, daysAgo],
    );
  }

  it('sums payout - collateral - open fee in each period', async () => {
    // one row per period, each with its own power of ten so a wrong period shows
    const net = (n: number) => 1000000000 + 5000000 + n;
    await closed(1, net(1), 1);
    await closed(2, net(10), 20);
    await closed(3, net(100), 60);
    await closed(4, net(1000), 120);
    await closed(5, net(10000), 300);
    await closed(6, net(100000), 500);

    expect(await service.realizedPnl('GA')).toEqual({
      d7: '1', d30: '11', d90: '111', d180: '1111', d365: '11111', all: '111111',
    });
  });

  it('rounds the open fee up, like the contract', async () => {
    await closed(1, 1000000000, 1, 'GA', 5000000001); // fee 5000000.001 -> 5000001

    expect((await service.realizedPnl('GA')).all).toBe('-5000001');
  });

  it('counts a liquidation as losing the collateral and the open fee', async () => {
    await closed(1, 0, 1);

    expect((await service.realizedPnl('GA')).all).toBe('-1005000000');
  });

  it('ignores open positions and other traders, and answers zeros', async () => {
    await position(1);
    await closed(2, 0, 1, 'GB');

    expect(await service.realizedPnl('GA')).toEqual({
      d7: '0', d30: '0', d90: '0', d180: '0', d365: '0', all: '0',
    });
  });
});

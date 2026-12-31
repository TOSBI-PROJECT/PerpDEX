import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runKeeper } from './keeper.js';

// Real PostgreSQL, fake chain. Tables live in their own schema, so dev data is never touched.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_keeper' });

beforeAll(async () => {
  const sql = ['0001_init', '0002_position_id_bigint']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_keeper CASCADE; CREATE SCHEMA test_keeper');
  await pool.query(sql);
});
beforeEach(() => pool.query('TRUNCATE orders, positions, keeper_attempts, keeper_heartbeat'));
afterAll(() => pool.end());

// --- database rows the way the indexer writes them ---

type Asset = 'XLM' | 'BTC' | 'ETH';
type Direction = 'long' | 'short';

const id = (n: number) => String(n);

const ENTRY = 4_400_000n; // 0.44
// collateral 100, leverage 5: a 90% loss is an 18% move against the position
const LONG_LIQUIDATION = 3_608_000n;
const SHORT_LIQUIDATION = 5_192_000n;

type PositionRow = {
  asset?: Asset;
  direction?: Direction;
  takeProfit?: bigint;
  stopLoss?: bigint;
  status?: 'opened' | 'closed';
};

async function position(n: number, row: PositionRow = {}) {
  const { asset = 'XLM', direction = 'long', takeProfit, stopLoss, status = 'opened' } = row;
  await pool.query(
    `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
       entry_price, take_profit, stop_loss, status, close_reason, opened_at)
     VALUES ($1, 'G', $2, $3, 1000000000, 5, 5000000000, 1, $4, $5, $6, $7, $8, now())`,
    [id(n), asset, direction, ENTRY, takeProfit, stopLoss, status, status === 'closed' ? 'manual' : null],
  );
}

type OrderRow = { asset?: Asset; direction?: Direction; limit?: bigint; status?: 'pending' | 'cancelled' };

async function order(n: number, row: OrderRow = {}) {
  const { asset = 'XLM', direction = 'long', limit = 4_500_000n, status = 'pending' } = row;
  await pool.query(
    `INSERT INTO orders (id, trader, asset, direction, collateral, leverage, limit_price, status, placed_at, updated_at)
     VALUES ($1, 'G', $2, $3, 1000000000, 5, $4, $5, now(), now())`,
    [n, asset, direction, limit, status],
  );
}

const failed = (action: string, target: string, secondsAgo: number) =>
  pool.query(
    `INSERT INTO keeper_attempts (action, target_id, outcome, error, created_at)
     VALUES ($1, $2, 'failed', 'x', now() - make_interval(secs => $3))`,
    [action, target, secondsAgo],
  );

const attempts = async () => (await pool.query('SELECT * FROM keeper_attempts ORDER BY id')).rows;
const lastRun = async (): Promise<Date | undefined> =>
  (await pool.query('SELECT last_run FROM keeper_heartbeat')).rows[0]?.last_run;

// --- fake chain ---

const nowSeconds = () => Math.floor(Date.now() / 1000);

function fakeChain(prices: Partial<Record<Asset, bigint>> = {}) {
  const all: Record<Asset, bigint> = { XLM: ENTRY, BTC: 900_000_000_000n, ETH: 30_000_000_000n, ...prices };
  const calls: string[] = [];
  return {
    calls,
    price: async (asset: Asset) => ({ price: all[asset], timestamp: nowSeconds() }),
    call: async (action: string, target: string) => {
      calls.push(`${action} ${target}`);
      return `hash-${calls.length}`;
    },
  };
}

async function callsAt(xlm: bigint) {
  const chain = fakeChain({ XLM: xlm });
  await runKeeper(chain, pool);
  return chain.calls;
}

// --- tests ---

describe('what to call', () => {
  it('liquidates a long at exactly 90% loss, not one step above', async () => {
    await position(1);

    expect(await callsAt(LONG_LIQUIDATION + 1n)).toEqual([]);
    expect(await callsAt(LONG_LIQUIDATION)).toEqual([`liquidate ${id(1)}`]);
  });

  it('liquidates a short at exactly 90% loss, not one step below', async () => {
    await position(1, { direction: 'short' });

    expect(await callsAt(SHORT_LIQUIDATION - 1n)).toEqual([]);
    expect(await callsAt(SHORT_LIQUIDATION)).toEqual([`liquidate ${id(1)}`]);
  });

  it.each([
    ['long take profit', { takeProfit: 4_800_000n }, 4_799_999n, 4_800_000n],
    ['long stop loss', { stopLoss: 4_000_000n }, 4_000_001n, 4_000_000n],
    ['short take profit', { direction: 'short' as const, takeProfit: 4_000_000n }, 4_000_001n, 4_000_000n],
    ['short stop loss', { direction: 'short' as const, stopLoss: 4_800_000n }, 4_799_999n, 4_800_000n],
  ])('executes a %s when the price reaches it', async (_name, row, before, reached) => {
    await position(1, row);

    expect(await callsAt(before)).toEqual([]);
    expect(await callsAt(reached)).toEqual([`execute_tp_sl ${id(1)}`]);
  });

  it('only liquidates a position whose stop loss is also passed', async () => {
    await position(1, { stopLoss: 4_000_000n });

    expect(await callsAt(3_000_000n)).toEqual([`liquidate ${id(1)}`]);
  });

  it('executes a long order at or below its limit', async () => {
    await order(7, { limit: 4_000_000n });

    expect(await callsAt(4_000_001n)).toEqual([]);
    expect(await callsAt(4_000_000n)).toEqual(['execute_limit 7']);
  });

  it('executes a short order at or above its limit', async () => {
    await order(7, { direction: 'short', limit: 4_800_000n });

    expect(await callsAt(4_799_999n)).toEqual([]);
    expect(await callsAt(4_800_000n)).toEqual(['execute_limit 7']);
  });

  it('ignores closed positions and orders that are not pending', async () => {
    await position(1, { status: 'closed' });
    await order(7, { status: 'cancelled' });

    expect(await callsAt(1_000_000n)).toEqual([]);
  });

  it('uses the price of each market', async () => {
    await position(1, { asset: 'BTC' }); // entry 0.44, BTC price far above: no loss
    await position(2);
    const chain = fakeChain({ XLM: LONG_LIQUIDATION });
    await runKeeper(chain, pool);

    expect(chain.calls).toEqual([`liquidate ${id(2)}`]);
  });

  it('goes liquidations first, then TP/SL, then limit orders', async () => {
    await order(7);
    await position(1, { takeProfit: 4_500_000n, direction: 'short' }); // price 0.35 passes it
    await position(2);

    expect(await callsAt(3_500_000n)).toEqual([`liquidate ${id(2)}`, `execute_tp_sl ${id(1)}`, 'execute_limit 7']);
  });
});

describe('prices', () => {
  it('skips a market whose price is older than 10 minutes', async () => {
    await position(1);
    await position(2, { asset: 'BTC' });
    const chain = fakeChain();
    chain.price = async (asset) => ({ price: 1n, timestamp: nowSeconds() - (asset === 'XLM' ? 601 : 0) });
    await runKeeper(chain, pool);

    expect(chain.calls).toEqual([`liquidate ${id(2)}`]);
  });

  it('keeps going when one market has no price', async () => {
    await position(1);
    await position(2, { asset: 'BTC' });
    const chain = fakeChain();
    chain.price = async (asset) => {
      if (asset === 'XLM') throw new Error('no price');
      return { price: 1n, timestamp: nowSeconds() };
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runKeeper(chain, pool);
    error.mockRestore();

    expect(chain.calls).toEqual([`liquidate ${id(2)}`]);
  });
});

describe('attempts', () => {
  it('records the transaction hash of a success', async () => {
    await position(1);
    await callsAt(LONG_LIQUIDATION);

    expect(await attempts()).toMatchObject([
      { action: 'liquidate', target_id: id(1), outcome: 'success', tx_hash: 'hash-1', error: null },
    ]);
  });

  it('records a failure, cut to 400 characters, and goes on to the next call', async () => {
    await position(1);
    await position(2);
    const chain = fakeChain({ XLM: LONG_LIQUIDATION });
    const send = chain.call;
    chain.call = async (action, target) => {
      const hash = await send(action, target);
      if (chain.calls.length === 1) throw new Error('x'.repeat(1000));
      return hash;
    };
    await runKeeper(chain, pool);

    const rows = await attempts();
    expect(rows.map((row) => row.outcome)).toEqual(['failed', 'success']);
    expect(rows[0].error).toHaveLength(400);
    expect(rows[0].tx_hash).toBeNull();
  });

  it('sends one call at a time', async () => {
    await position(1);
    await position(2);
    let running = 0;
    let most = 0;
    const chain = fakeChain({ XLM: LONG_LIQUIDATION });
    chain.call = async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return 'hash';
    };
    await runKeeper(chain, pool);

    expect(most).toBe(1);
  });
});

describe('backoff', () => {
  it('retries a failed liquidation and TP/SL at once', async () => {
    await position(1);
    await position(2, { direction: 'short', takeProfit: 4_000_000n });
    await failed('liquidate', id(1), 0);
    await failed('execute_tp_sl', id(2), 0);

    expect(await callsAt(3_500_000n)).toEqual([`liquidate ${id(1)}`, `execute_tp_sl ${id(2)}`]);
  });

  it.each([
    { failures: 1, wait: 30 },
    { failures: 2, wait: 60 },
    { failures: 3, wait: 120 },
    { failures: 6, wait: 900 },
    { failures: 40, wait: 900 },
  ])('waits $wait s after $failures failures of a limit order', async ({ failures, wait }) => {
    await order(7);
    for (let n = 1; n < failures; n++) await failed('execute_limit', '7', 5000);
    await failed('execute_limit', '7', wait - 5);
    expect(await callsAt(ENTRY)).toEqual([]);

    await pool.query('UPDATE keeper_attempts SET created_at = created_at - interval \'10 seconds\'');
    expect(await callsAt(ENTRY)).toEqual(['execute_limit 7']);
  });

  it('does not back off after TriggerNotReached, but still records it', async () => {
    await order(7);
    const chain = fakeChain();
    chain.call = async (action, target) => {
      chain.calls.push(`${action} ${target}`);
      throw new Error('HostError: Error(Contract, #12)');
    };
    await runKeeper(chain, pool);
    await runKeeper(chain, pool);

    expect(chain.calls).toEqual(['execute_limit 7', 'execute_limit 7']);
    expect((await attempts()).map((row) => row.outcome)).toEqual(['failed', 'failed']);
  });

  it('counts the failures of each order on its own', async () => {
    await order(7);
    await order(8);
    await failed('execute_limit', '7', 0);

    expect(await callsAt(ENTRY)).toEqual(['execute_limit 8']);
  });
});

describe('heartbeat', () => {
  it('is written even when there is nothing to do', async () => {
    const before = Date.now();
    await runKeeper(fakeChain(), pool);

    expect((await lastRun())!.getTime()).toBeGreaterThan(before - 1000);
  });

  it('is updated again after each transaction', async () => {
    await position(1);
    await position(2);
    const seen: Date[] = [];
    const chain = fakeChain({ XLM: LONG_LIQUIDATION });
    chain.call = async () => {
      seen.push((await lastRun())!);
      await pool.query("UPDATE keeper_heartbeat SET last_run = '2000-01-01'");
      return 'hash';
    };
    await runKeeper(chain, pool);

    expect(seen).toHaveLength(2);
    expect(seen[1]!.getFullYear()).toBeGreaterThan(2000);
    expect((await lastRun())!.getFullYear()).toBeGreaterThan(2000);
  });
});

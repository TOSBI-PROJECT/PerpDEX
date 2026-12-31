import { readFileSync } from 'node:fs';
import { Address, Contract, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_SIZE, runIndexer } from './indexer.js';

// Real PostgreSQL, fake RPC. Tables live in their own schema, so dev data is never touched.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_indexer' });

beforeAll(async () => {
  const sql = ['0001_init']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_indexer CASCADE; CREATE SCHEMA test_indexer');
  await pool.query(sql);
});
beforeEach(() =>
  pool.query('TRUNCATE indexer_cursor, chain_events, orders, positions'),
);
afterAll(() => pool.end());

// --- building events the way the contracts publish them ---

const TRADING = 'CCABDO7UZXYE4W6GVSEGSNNZTKSLFQGKXXQTH6OX7M7GKZ4Z6CUJNGZN';
const VAULT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4';
const TRADER = Keypair.random().publicKey();
const POSITION = '9007199254740993'; // above 2^53, so a detour through Number would show

const sym = (v: string) => nativeToScVal(v, { type: 'symbol' });
const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
const u32 = (v: number) => nativeToScVal(v, { type: 'u32' });
const u64 = (v: number | bigint) => nativeToScVal(v, { type: 'u64' });
const address = (v: string) => new Address(v).toScVal();
const optional = (v: bigint | null) => (v === null ? xdr.ScVal.scvVoid() : i128(v));

const map = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: sym(key), val: fields[key]! })),
  );

const cursorAt = (ledger: number, n = 0) =>
  `${(BigInt(ledger) << 32n).toString().padStart(19, '0')}-${String(n).padStart(10, '0')}`;

let sequence = 0;
function event(name: string, fields: Record<string, xdr.ScVal>, extra: { contract?: string } = {}) {
  sequence += 1;
  return {
    id: cursorAt(500, sequence),
    type: 'contract' as const,
    contractId: new Contract(extra.contract ?? TRADING),
    topic: [sym(name)],
    value: map(fields),
    ledger: 500,
    ledgerClosedAt: '2026-12-29T10:00:00Z',
    txHash: 'ab'.repeat(32),
    transactionIndex: 0,
    operationIndex: 0,
  };
}

const opened = (overrides: Record<string, xdr.ScVal> = {}) =>
  event('position_opened', {
    position_id: u64(BigInt(POSITION)),
    trader: address(TRADER),
    asset: sym('XLM'),
    direction: u32(0),
    collateral: i128(1_000_000_000n),
    leverage: u32(5),
    notional: i128(5_000_000_000n),
    quantity: i128(11_363_636_363n),
    entry_price: i128(4_400_000n),
    ...overrides,
  });

const closed = ({ status = 1, reason = 0, pnl = 500_000_000n, payout = 1_495_000_000n } = {}) =>
  event(
    'position_closed',
    {
      position_id: u64(BigInt(POSITION)),
      status: u32(status),
      pnl: i128(pnl),
      payout: i128(payout),
      reason: u32(reason),
      close_price: i128(4_840_000n),
      close_ts: u64(1_798_538_400),
    },
  );

const tpSl = (tp: bigint | null, sl: bigint | null) =>
  event('tp_sl_updated', { position_id: u64(BigInt(POSITION)), take_profit: optional(tp), stop_loss: optional(sl) });

const orderSetted = (orderId: number) =>
  event('order_setted', {
    order_id: u64(orderId),
    trader: address(TRADER),
    asset: sym('BTC'),
    direction: u32(1),
    collateral: i128(2_000_000_000n),
    leverage: u32(3),
    limit_price: i128(900_000_000_000n),
  });

// --- fake RPC ---

type Page = { events?: ReturnType<typeof event>[]; scannedTo?: number; latestLedger?: number };

/** Serves `pages` in order; after the last one, serves empty caught-up pages. */
function fakeRpc(pages: Page[], health = { oldestLedger: 1, latestLedger: 1000 }) {
  const requests: any[] = [];
  return {
    requests,
    getHealth: async () => ({ status: 'healthy' as const, ledgerRetentionWindow: 120960, ...health }),
    getEvents: async (request: any) => {
      requests.push(request);
      if (requests.length > 10) throw new Error('indexer does not stop reading');
      const page = pages[requests.length - 1] ?? {};
      const latestLedger = page.latestLedger ?? health.latestLedger;
      return {
        events: page.events ?? [],
        cursor: cursorAt(page.scannedTo ?? latestLedger),
        latestLedger,
        oldestLedger: health.oldestLedger,
        latestLedgerCloseTime: '0',
        oldestLedgerCloseTime: '0',
      };
    },
  };
}

const config = { contractIds: [TRADING, VAULT], startLedger: 100 };
const run = (rpc: ReturnType<typeof fakeRpc>) => runIndexer(rpc, pool, config);
const rows = async (table: string) => (await pool.query(`SELECT * FROM ${table}`)).rows;

// --- tests ---

describe('cursor', () => {
  it('starts the first run at START_LEDGER and saves where it stopped', async () => {
    const rpc = fakeRpc([{}]);
    await run(rpc);

    expect(rpc.requests[0].startLedger).toBe(100);
    expect(rpc.requests[0].filters).toEqual([{ type: 'contract', contractIds: config.contractIds }]);
    expect(await rows('indexer_cursor')).toMatchObject([{ cursor: cursorAt(1000), ledger: '1000' }]);
  });

  it('starts at the oldest ledger, with a warning, when START_LEDGER is gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rpc = fakeRpc([{}], { oldestLedger: 300, latestLedger: 1000 });
    await run(rpc);

    expect(rpc.requests[0].startLedger).toBe(300);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('resumes from the saved cursor', async () => {
    await run(fakeRpc([{}]));
    const rpc = fakeRpc([{}]);
    await run(rpc);

    expect(rpc.requests[0].cursor).toBe(cursorAt(1000));
    expect(rpc.requests[0].startLedger).toBeUndefined();
  });

  it('keeps reading until the scan reaches the latest ledger, even on empty pages', async () => {
    const rpc = fakeRpc([{ scannedTo: 600 }, { scannedTo: 1000 }]);
    await run(rpc);

    expect(rpc.requests).toHaveLength(2);
    expect(rpc.requests[1].cursor).toBe(cursorAt(600));
  });

  it('reads again after a full page', async () => {
    const full = Array.from({ length: PAGE_SIZE }, () =>
      event('deposited', { amount: i128(1n) }, { contract: VAULT }),
    );
    const rpc = fakeRpc([{ events: full }, {}]);
    await run(rpc);

    expect(rpc.requests[0].limit).toBe(PAGE_SIZE);
    expect(rpc.requests).toHaveLength(2);
  });

  it('sets caught_up_at only when nothing newer is left', async () => {
    const rpc = fakeRpc([{ scannedTo: 600 }]);
    rpc.getEvents = vi
      .fn(rpc.getEvents)
      .mockImplementationOnce(rpc.getEvents)
      .mockRejectedValueOnce(new Error('rpc down'));
    await expect(run(rpc)).rejects.toThrow('rpc down');

    expect(await rows('indexer_cursor')).toMatchObject([{ ledger: '600', caught_up_at: null }]);

    await run(fakeRpc([{}]));
    expect((await rows('indexer_cursor'))[0].caught_up_at).toBeInstanceOf(Date);
  });
});

describe('events', () => {
  it('stores each event once, with big values as strings', async () => {
    const deposit = event('deposited', { amount: i128(1_000n) }, { contract: VAULT });
    const close = closed();
    const change = event('change_executed', { id: u64(7) });
    const events = [deposit, close, change];

    await run(fakeRpc([{ events }]));
    await pool.query('DELETE FROM indexer_cursor');
    await run(fakeRpc([{ events }]));

    const stored = await pool.query('SELECT * FROM chain_events ORDER BY event_id');
    expect(stored.rows).toMatchObject([
      {
        event_id: deposit.id,
        contract_id: VAULT,
        name: 'deposited',
        ledger: '500',
        tx_hash: deposit.txHash,
        data: { amount: '1000' },
        closed_at: new Date('2026-12-29T10:00:00Z'),
      },
      { name: 'position_closed', data: { position_id: POSITION, pnl: '500000000', status: 1 } },
      { name: 'change_executed', data: { id: '7' } },
    ]);
    expect(stored.rows).toHaveLength(3);
  });
});

describe('positions', () => {
  it('adds an open position and stores the decoded event', async () => {
    await run(fakeRpc([{ events: [opened()] }]));

    expect(await rows('positions')).toMatchObject([
      {
        id: POSITION,
        trader: TRADER,
        asset: 'XLM',
        direction: 'long',
        collateral: '1000000000',
        leverage: 5,
        notional: '5000000000',
        quantity: '11363636363',
        entry_price: '4400000',
        status: 'opened',
        opened_at: new Date('2026-12-29T10:00:00Z'),
      },
    ]);
    expect(await rows('chain_events')).toMatchObject([
      {
        contract_id: TRADING,
        name: 'position_opened',
        ledger: '500',
        data: { position_id: POSITION, trader: TRADER, collateral: '1000000000' },
      },
    ]);
  });

  it('closes a position', async () => {
    await run(fakeRpc([{ events: [opened(), closed()] }]));

    expect(await rows('positions')).toMatchObject([
      {
        status: 'closed',
        close_reason: 'manual',
        close_price: '4840000',
        pnl: '500000000',
        payout: '1495000000',
        closed_at: new Date('2026-12-29T10:00:00Z'),
      },
    ]);
  });

  it('records a liquidation with a zero payout', async () => {
    const liquidation = closed({ status: 2, reason: 3, pnl: -950_000_000n, payout: 0n });
    await run(fakeRpc([{ events: [opened(), liquidation] }]));

    expect(await rows('positions')).toMatchObject([
      { status: 'liquidated', close_reason: 'liquidation', pnl: '-950000000', payout: '0' },
    ]);
  });

  it('reads the 32-byte ids published before position ids became u64', async () => {
    const legacy = Buffer.alloc(32);
    legacy.writeBigUInt64BE(BigInt(POSITION), 24);
    await run(fakeRpc([{ events: [opened({ position_id: xdr.ScVal.scvBytes(legacy) })] }]));

    expect(await rows('positions')).toMatchObject([{ id: POSITION }]);
    expect(await rows('chain_events')).toMatchObject([{ data: { position_id: legacy.toString('hex') } }]);
  });

  it('sets and clears TP/SL', async () => {
    await run(fakeRpc([{ events: [opened(), tpSl(5_000_000n, 4_000_000n)] }]));
    expect(await rows('positions')).toMatchObject([{ take_profit: '5000000', stop_loss: '4000000' }]);

    await run(fakeRpc([{ events: [tpSl(null, 4_100_000n)] }]));
    expect(await rows('positions')).toMatchObject([{ take_profit: null, stop_loss: '4100000' }]);
  });
});

describe('orders', () => {
  it('follows an order from placed to executed or cancelled', async () => {
    await run(fakeRpc([{ events: [orderSetted(1), orderSetted(2)] }]));
    expect(await rows('orders')).toMatchObject([
      { id: '1', status: 'pending', direction: 'short', limit_price: '900000000000' },
      { id: '2', status: 'pending' },
    ]);

    await run(
      fakeRpc([
        {
          events: [
            opened(),
            event('order_executed', { order_id: u64(1), position_id: u64(BigInt(POSITION)) }),
            event('order_cancelled', { order_id: u64(2) }),
          ],
        },
      ]),
    );
    expect((await pool.query('SELECT id, status, position_id FROM orders ORDER BY id')).rows).toEqual([
      { id: '1', status: 'executed', position_id: POSITION },
      { id: '2', status: 'cancelled', position_id: null },
    ]);
  });
});

describe('safety', () => {
  const notifications = async (action: () => Promise<void>) => {
    const listener = new pg.Client({ connectionString: url });
    const seen: string[] = [];
    await listener.connect();
    listener.on('notification', (n) => seen.push(`${n.channel}:${n.payload}`));
    await listener.query('LISTEN positions; LISTEN orders');
    await action();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await listener.end();
    return seen.sort();
  };

  it('changes and announces nothing when the same events are replayed', async () => {
    const events = [opened(), closed(), orderSetted(1)];
    const snapshot = async () => [await rows('chain_events'), await rows('positions'), await rows('orders')];

    const first = await notifications(() => run(fakeRpc([{ events }])));
    expect(first).toEqual(['orders:1', `positions:${POSITION}`]);
    const before = await snapshot();

    await pool.query('DELETE FROM indexer_cursor');
    const second = await notifications(() => run(fakeRpc([{ events }])));

    expect(second).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('saves nothing from a page when one event fails', async () => {
    const bad = opened({ asset: sym('DOGE') });
    await expect(run(fakeRpc([{ events: [orderSetted(1), bad] }]))).rejects.toThrow();

    expect(await rows('chain_events')).toEqual([]);
    expect(await rows('orders')).toEqual([]);
    expect(await rows('indexer_cursor')).toEqual([]);
  });
});

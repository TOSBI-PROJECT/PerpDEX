import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startEvents } from './events.js';

// Real PostgreSQL and real sockets. Rows live in their own schema.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_events' });
// the name lets a test drop the LISTEN connection, and only that one
const listenConfig = { connectionString: url, application_name: 'test-listen' };

const id = (n: number) => String(n);

beforeAll(async () => {
  const sql = ['0001_init']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_events CASCADE; CREATE SCHEMA test_events');
  await pool.query(sql);
});
afterAll(() => pool.end());

let server: Server;
let events: { stop(): Promise<void> };
let clients: WebSocket[] = [];

async function start() {
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  events = await startEvents(server, pool, listenConfig);
}

async function stop() {
  await events.stop();
  await new Promise((resolve) => server.close(resolve));
}

beforeEach(async () => {
  await pool.query('TRUNCATE orders, positions');
  await start();
});
afterEach(async () => {
  for (const client of clients) client.terminate();
  clients = [];
  await stop();
});

function connect(path: string) {
  const socket = new WebSocket(`ws://localhost:${(server.address() as AddressInfo).port}${path}`);
  clients.push(socket);
  const messages: any[] = [];
  socket.on('message', (data) => messages.push(JSON.parse(String(data))));
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const closed = new Promise<number>((resolve) => socket.once('close', resolve));
  return { messages, opened, closed };
}

async function position(n: number, trader: string) {
  await pool.query(
    `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
       entry_price, status, opened_at)
     VALUES ($1, $2, 'XLM', 'long', 1000000000, 5, 5000000000, 1, 4400000, 'opened', now())`,
    [id(n), trader],
  );
}

// what the indexer does after writing a row
const notify = (channel: string, payload: string) => pool.query('SELECT pg_notify($1, $2)', [channel, payload]);

const TRADER = 'GDOVFRRYEBASHQ5CU6WL37NJXV7TE2LREGQLN7RMEIIA2R3K7DUAZJNB';
const OTHER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

describe('startEvents', () => {
  it('sends a changed position to its trader only, shaped like REST', async () => {
    const mine = connect(`/ws?trader=${TRADER}`);
    const theirs = connect(`/ws?trader=${OTHER}`);
    await Promise.all([mine.opened, theirs.opened]);
    await position(1, TRADER);
    await position(2, OTHER);

    await notify('positions', id(1));
    await notify('positions', id(2));

    await vi.waitFor(() => expect(theirs.messages).toHaveLength(1));
    expect(mine.messages).toHaveLength(1);
    expect(mine.messages[0]).toMatchObject({
      type: 'position',
      data: { id: id(1), status: 'opened', collateral: '1000000000' },
    });
  });

  it('sends the closing transaction with the position, like REST', async () => {
    const mine = connect(`/ws?trader=${TRADER}`);
    await mine.opened;
    await position(3, TRADER);
    await pool.query(
      `INSERT INTO chain_events (event_id, contract_id, name, ledger, tx_hash, data, closed_at)
       VALUES ('c3', 'C', 'position_closed', 1, 'close-hash', '{"position_id":"3"}', now())`,
    );

    await notify('positions', id(3));

    await vi.waitFor(() => expect(mine.messages).toHaveLength(1));
    expect(mine.messages[0].data.close_tx_hash).toBe('close-hash');
  });

  it('sends a changed order', async () => {
    const mine = connect(`/ws?trader=${TRADER}`);
    await mine.opened;
    await pool.query(
      `INSERT INTO orders (id, trader, asset, direction, collateral, leverage, limit_price, status, placed_at, updated_at)
       VALUES (7, $1, 'XLM', 'long', 1000000000, 5, 4400000, 'pending', now(), now())`,
      [TRADER],
    );

    await notify('orders', '7');

    await vi.waitFor(() => expect(mine.messages).toHaveLength(1));
    expect(mine.messages[0]).toMatchObject({ type: 'order', data: { id: '7', status: 'pending' } });
  });

  it('closes a connection without a valid trader', async () => {
    expect(await connect('/ws?trader=abc').closed).toBe(1008);
    expect(await connect('/ws').closed).toBe(1008);
  });

  it('closes every socket when the LISTEN connection drops, then works again', async () => {
    const first = connect(`/ws?trader=${TRADER}`);
    await first.opened;

    await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'test-listen'`);
    await first.closed;

    // a client retries: it is refused until LISTEN is back, then gets messages again
    await position(1, TRADER);
    await vi.waitFor(
      async () => {
        const again = connect(`/ws?trader=${TRADER}`);
        await again.opened;
        await notify('positions', id(1));
        await vi.waitFor(() => expect(again.messages).not.toHaveLength(0), { timeout: 300 });
      },
      { timeout: 4000, interval: 200 },
    );
  });

  it('serves a client that reconnects after an api restart', async () => {
    const before = connect(`/ws?trader=${TRADER}`);
    await before.opened;

    await stop();
    await before.closed;
    await position(1, TRADER); // changes while the api is down, so only REST can show it
    await start();

    const after = connect(`/ws?trader=${TRADER}`);
    await after.opened;
    await notify('positions', id(1));
    await vi.waitFor(() => expect(after.messages).toHaveLength(1));
  });
});

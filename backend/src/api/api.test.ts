import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiModule } from './api.module.js';

// The real Nest app over HTTP, on a real PostgreSQL schema of its own.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_http' });

const trader = Keypair.random().publicKey();
const positionId = '9007199254740993'; // above 2^53
let app: INestApplication;
let base: string;

beforeAll(async () => {
  const sql = ['0001_init']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_http CASCADE; CREATE SCHEMA test_http');
  await pool.query(sql);
  await pool.query(
    `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity,
       entry_price, status, opened_at)
     VALUES ($1, $2, 'XLM', 'long', 1000000000, 5, 5000000000, 1, 4400000, 'opened', now())`,
    [positionId, trader],
  );
  await pool.query(
    `INSERT INTO orders (id, trader, asset, direction, collateral, leverage, limit_price, status, placed_at, updated_at)
     VALUES (7, $1, 'XLM', 'long', 1000000000, 5, 4400000, 'pending', now(), now())`,
    [trader],
  );
  app = await NestFactory.create(ApiModule.register(pool), { logger: false });
  await app.listen(0);
  base = await app.getUrl();
});

afterAll(async () => {
  await app?.close();
  await pool.end();
});

async function get(path: string) {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as any };
}

describe('GET /positions', () => {
  it('lists the trader positions', async () => {
    const { status, body } = await get(`/positions?trader=${trader}&status=opened`);

    expect(status).toBe(200);
    expect(body.items.map((p: any) => p.id)).toEqual([positionId]);
    expect(body.next_cursor).toBeNull();
  });

  it.each([
    ['no trader', ''],
    ['a bad trader', 'trader=abc'],
    ['a trader given twice', `trader=${trader}&trader=${trader}`],
  ])('answers 400 for %s', async (_, query) => {
    expect(await get(`/positions?${query}`)).toEqual({ status: 400, body: { error: 'invalid trader' } });
  });

  it('answers 400 for a status positions do not have', async () => {
    expect(await get(`/positions?trader=${trader}&status=pending`))
      .toEqual({ status: 400, body: { error: 'invalid status' } });
  });

  it('answers 400 for a cursor that is not a position id', async () => {
    expect(await get(`/positions?trader=${trader}&cursor=abc`))
      .toEqual({ status: 400, body: { error: 'invalid cursor' } });
  });

  it('answers one position by id', async () => {
    const { status, body } = await get(`/positions/${positionId}`);

    expect(status).toBe(200);
    expect(body).toMatchObject({ id: positionId, trader, collateral: '1000000000' });
  });

  it('answers the transaction that closed the position, or null', async () => {
    const read = async () => [
      (await get(`/positions/${positionId}`)).body.close_tx_hash,
      (await get(`/positions?trader=${trader}`)).body.items[0].close_tx_hash,
    ];
    const event = (name: string, hash: string) => pool.query(
      `INSERT INTO chain_events (event_id, contract_id, name, ledger, tx_hash, data, closed_at)
       VALUES ($1, 'C', $2, 1, $3, $4, now())`,
      [name, name, hash, JSON.stringify({ position_id: positionId })],
    );

    await event('position_opened', 'open-hash');
    expect(await read()).toEqual([null, null]);
    await event('position_closed', 'close-hash');
    expect(await read()).toEqual(['close-hash', 'close-hash']);
  });

  it('finds the close event of the old contract, which wrote the id as 64 hex characters', async () => {
    await pool.query('DELETE FROM chain_events');
    await pool.query(
      `INSERT INTO chain_events (event_id, contract_id, name, ledger, tx_hash, data, closed_at)
       VALUES ('old', 'C', 'position_closed', 1, 'old-hash', $1, now())`,
      [JSON.stringify({ position_id: BigInt(positionId).toString(16).padStart(64, '0') })],
    );

    expect((await get(`/positions/${positionId}`)).body.close_tx_hash).toBe('old-hash');
  });

  it('answers 404 for an unknown id', async () => {
    for (const id of ['99', 'f'.repeat(64)]) {
      expect(await get(`/positions/${id}`))
        .toEqual({ status: 404, body: { error: 'position not found' } });
    }
  });
});

describe('GET /orders', () => {
  it('lists the trader orders', async () => {
    const { status, body } = await get(`/orders?trader=${trader}&status=pending`);

    expect(status).toBe(200);
    expect(body.items.map((o: any) => o.id)).toEqual(['7']);
  });

  it('answers 400 for a status orders do not have', async () => {
    expect(await get(`/orders?trader=${trader}&status=opened`))
      .toEqual({ status: 400, body: { error: 'invalid status' } });
  });

  it.each(['abc', '99999999999999999999'])('answers 400 for cursor %s', async (cursor) => {
    expect(await get(`/orders?trader=${trader}&cursor=${cursor}`))
      .toEqual({ status: 400, body: { error: 'invalid cursor' } });
  });
});

describe('GET /pnl', () => {
  it('answers every period', async () => {
    expect(await get(`/pnl?trader=${trader}`)).toEqual({
      status: 200,
      body: { d7: '0', d30: '0', d90: '0', d180: '0', d365: '0', all: '0' },
    });
  });

  it('answers 400 for a bad trader', async () => {
    expect((await get('/pnl?trader=abc')).status).toBe(400);
  });
});

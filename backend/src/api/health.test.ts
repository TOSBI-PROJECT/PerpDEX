import { readFileSync } from 'node:fs';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiModule } from './api.module.js';

// The real Nest app over HTTP, on a real PostgreSQL schema of its own.
const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_health' });
// Nothing listens on port 1: this is a database that is down.
const deadPool = new pg.Pool({ connectionString: 'postgres://perpdex:perpdex@localhost:1/perpdex' });
const apps: INestApplication[] = [];
let base: string;
let deadBase: string;

async function start(db: pg.Pool) {
  const app = await NestFactory.create(ApiModule.register(db), { logger: false });
  await app.listen(0);
  apps.push(app);
  return app.getUrl();
}

beforeAll(async () => {
  const sql = ['0001_init', '0002_position_id_bigint']
    .map((name) => readFileSync(new URL(`../../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration')[0])
    .join('\n');
  await pool.query('DROP SCHEMA IF EXISTS test_health CASCADE; CREATE SCHEMA test_health');
  await pool.query(sql);
  base = await start(pool);
  deadBase = await start(deadPool);
});

beforeEach(() => pool.query('TRUNCATE indexer_cursor, keeper_heartbeat'));

afterAll(async () => {
  for (const app of apps) await app.close();
  await pool.end();
  await deadPool.end();
});

// How many seconds ago each one last did its job; null means it never has.
async function seed(indexer: number | null, keeper: number | null) {
  await pool.query(
    `INSERT INTO indexer_cursor (cursor, ledger, caught_up_at)
     VALUES ('c', 1, now() - make_interval(secs => $1))`,
    [indexer],
  );
  if (keeper === null) return;
  await pool.query('INSERT INTO keeper_heartbeat (last_run) VALUES (now() - make_interval(secs => $1))', [keeper]);
}

async function health(from = base) {
  const res = await fetch(`${from}/health`);
  return { status: res.status, body: (await res.json()) as any };
}

// The request itself takes time, so a lag may read a few seconds higher than it was seeded.
function expectLag(actual: unknown, seeded: number) {
  expect(Number.isInteger(actual)).toBe(true);
  expect(actual).toBeGreaterThanOrEqual(seeded);
  expect(actual).toBeLessThan(seeded + 5);
}

describe('GET /health', () => {
  it.each([
    ['both are recent', 30, 5, 200],
    ['both are just inside 2 minutes', 115, 115, 200],
    ['the indexer is over 2 minutes behind', 125, 5, 503],
    ['the keeper has been silent for over 2 minutes', 30, 125, 503],
  ])('answers when %s', async (_, indexer, keeper, expected) => {
    await seed(indexer, keeper);

    const { status, body } = await health();

    expect(status).toBe(expected);
    expect(Object.keys(body).sort()).toEqual(['database', 'indexer_lag_s', 'keeper_lag_s']);
    expect(body.database).toBe('ok');
    expectLag(body.indexer_lag_s, indexer);
    expectLag(body.keeper_lag_s, keeper);
  });

  it('answers 503 when the indexer has never caught up', async () => {
    await seed(null, 5);

    const { status, body } = await health();

    expect(status).toBe(503);
    expect(body).toMatchObject({ database: 'ok', indexer_lag_s: null });
  });

  it('answers 503 when the keeper has never run', async () => {
    await seed(30, null);

    const { status, body } = await health();

    expect(status).toBe(503);
    expect(body).toMatchObject({ database: 'ok', keeper_lag_s: null });
  });

  it('answers 503 on an empty database', async () => {
    expect(await health()).toEqual({
      status: 503,
      body: { database: 'ok', indexer_lag_s: null, keeper_lag_s: null },
    });
  });

  it('answers 503 with the same fields when the database is down', async () => {
    expect(await health(deadBase)).toEqual({
      status: 503,
      body: { database: 'error', indexer_lag_s: null, keeper_lag_s: null },
    });
  });
});

describe('read routes when the database is down', () => {
  const trader = Keypair.random().publicKey();

  it.each([
    `/positions?trader=${trader}`,
    `/positions/1`,
    `/orders?trader=${trader}`,
    `/pnl?trader=${trader}`,
  ])('answers 503 for %s', async (path) => {
    const res = await fetch(deadBase + path);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'database unavailable' });
  });
});

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiModule } from './api.module.js';

// The real Nest app over HTTP. The chain is faked; the database is never asked.
const pool = new pg.Pool();
const vaultBalances = vi.fn<() => Promise<[bigint, bigint]>>();
const unused = async (): Promise<never> => { throw new Error('unused'); };
let app: INestApplication;
let base: string;

// A new app for every test, so that none starts with another's cache.
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vaultBalances.mockReset().mockResolvedValue([6000000000000n, 10000000000n]);
  app = await NestFactory.create(ApiModule.register(pool, { vaultBalances, price: unused, sideCap: unused, usdcBalance: unused, sendUsdc: unused }), { logger: false });
  await app.listen(0);
  base = await app.getUrl();
});

afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

async function vault() {
  const res = await fetch(`${base}/vault`);
  return { status: res.status, body: (await res.json()) as any };
}

const answer = { status: 200, body: { capital: '6000000000000', reserved: '10000000000' } };

describe('GET /vault', () => {
  it('answers capital and reserved as strings', async () => {
    expect(await vault()).toEqual(answer);
  });

  it('asks the chain once within 5 seconds', async () => {
    await vault();
    vi.advanceTimersByTime(4_999);

    expect(await vault()).toEqual(answer);
    expect(vaultBalances).toHaveBeenCalledTimes(1);
  });

  it('asks again after 5 seconds', async () => {
    await vault();
    vaultBalances.mockResolvedValue([7000000000000n, 0n]);
    vi.advanceTimersByTime(5_000);

    expect((await vault()).body).toEqual({ capital: '7000000000000', reserved: '0' });
  });

  it('asks the chain once for requests that arrive together', async () => {
    let release!: (value: [bigint, bigint]) => void;
    vaultBalances.mockReturnValue(new Promise((resolve) => (release = resolve)));
    const both = Promise.all([vault(), vault()]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    release([6000000000000n, 10000000000n]);

    expect(await both).toEqual([answer, answer]);
    expect(vaultBalances).toHaveBeenCalledTimes(1);
  });

  it('answers 503 when the RPC fails, not an old value', async () => {
    await vault();
    vaultBalances.mockRejectedValue(new Error('timeout'));
    vi.advanceTimersByTime(5_000);

    expect(await vault()).toEqual({ status: 503, body: { error: 'rpc unavailable' } });
  });

  it('does not remember a failure', async () => {
    vaultBalances.mockRejectedValueOnce(new Error('timeout'));
    await vault();

    expect(await vault()).toEqual(answer);
  });
});

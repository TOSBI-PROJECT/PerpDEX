import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Keypair } from '@stellar/stellar-sdk';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiModule } from './api.module.js';

// The real Nest app over HTTP. The chain is faked; the database is never asked.
const pool = new pg.Pool();
const unused = async (): Promise<never> => { throw new Error('unused'); };
// null means the address has no tUSDC trustline
const usdcBalance = vi.fn<(address: string) => Promise<bigint | null>>();
const sendUsdc = vi.fn<(address: string, amount: bigint) => Promise<string>>();
const chain = { vaultBalances: unused, price: unused, sideCap: unused, usdcBalance, sendUsdc };
const THOUSAND = 1_000n * 10_000_000n;
const address = Keypair.random().publicKey();
let app: INestApplication;
let base: string;

beforeEach(async () => {
  usdcBalance.mockReset().mockResolvedValue(0n);
  sendUsdc.mockReset().mockResolvedValue('abc123');
  app = await NestFactory.create(ApiModule.register(pool, chain), { logger: false });
  await app.listen(0);
  base = await app.getUrl();
});

afterEach(() => app.close());

async function faucet(body: unknown = { address }) {
  const res = await fetch(`${base}/faucet`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const sent = { status: 200, body: { hash: 'abc123' } };
const refused = (error: string) => ({ status: 400, body: { error } });
const full = refused('address already holds 1,000 tUSDC or more');

describe('POST /faucet', () => {
  it('sends 1,000 tUSDC', async () => {
    expect(await faucet()).toEqual(sent);
    expect(sendUsdc).toHaveBeenCalledExactlyOnceWith(address, THOUSAND);
  });

  it('still sends just under 1,000', async () => {
    usdcBalance.mockResolvedValue(THOUSAND - 1n);

    expect(await faucet()).toEqual(sent);
  });

  it.each([
    ['no address', {}],
    ['a bad address', { address: 'abc' }],
    ['an address that is not a string', { address: [address] }],
  ])('answers 400 for %s', async (_, body) => {
    expect(await faucet(body)).toEqual(refused('invalid address'));
    expect(usdcBalance).not.toHaveBeenCalled();
  });

  it('refuses an address without a trustline', async () => {
    usdcBalance.mockResolvedValue(null);

    expect(await faucet()).toEqual(refused('no tUSDC trustline'));
    expect(sendUsdc).not.toHaveBeenCalled();
  });

  it('refuses an address that holds 1,000 or more', async () => {
    usdcBalance.mockResolvedValue(THOUSAND);

    expect(await faucet()).toEqual(full);
    expect(sendUsdc).not.toHaveBeenCalled();
  });

  it('sends one payment at a time, and pays the same address only once', async () => {
    const balances = new Map<string, bigint>();
    let sending = 0;
    let most = 0;
    usdcBalance.mockImplementation(async (to) => balances.get(to) ?? 0n);
    sendUsdc.mockImplementation(async (to, amount) => {
      most = Math.max(most, ++sending);
      await new Promise((resolve) => setTimeout(resolve, 50));
      sending--;
      balances.set(to, amount);
      return 'abc123';
    });

    const other = Keypair.random().publicKey();
    const answers = await Promise.all([faucet(), faucet(), faucet({ address: other })]);

    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 400]);
    expect(most).toBe(1);
  });

  it('answers 503 when the payment fails, and serves the next request', async () => {
    sendUsdc.mockRejectedValueOnce(new Error('tx_bad_seq'));

    expect(await faucet()).toEqual({ status: 503, body: { error: 'rpc unavailable' } });
    expect(await faucet()).toEqual(sent);
  });
});

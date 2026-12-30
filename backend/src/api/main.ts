import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from './api.module.js';
import { startEvents } from './events.js';
import { rpc } from '@stellar/stellar-sdk';
import { createChain } from '../keeper/chain.js';
import { createFaucet } from './faucet.js';
import pg from 'pg';
import { Logger } from '@nestjs/common';

function env(name: string): string {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
}

const pool = new pg.Pool({ connectionString: env('DATABASE_URL') });
pool.on('error', (error) => new Logger('Api').error(error));

const server = new rpc.Server(env('RPC_URL'));
const chain = createChain(server, env('FAUCET_SECRET'), env('TRADING_ID'), env('ORACLE_ID'));
const faucet = createFaucet(server, env('FAUCET_SECRET'));
const vaultId = env('VAULT_ID');

const app = await NestFactory.create(ApiModule.register(pool, {
    vaultBalances: () => chain.read(vaultId, 'balances'),
    price: chain.price,
    sideCap: chain.sideCap,
    ...faucet,
}), {
    // the website runs on another port, so the browser needs this
    cors: {origin: process.env.WEB_ORIGIN ?? 'http://localhost:3001'},
});
await startEvents(app.getHttpServer(), pool, { connectionString: env('DATABASE_URL') });
await app.listen(Number(process.env.PORT ?? 3000));

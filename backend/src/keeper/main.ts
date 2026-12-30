import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { rpc } from '@stellar/stellar-sdk';
import pg from 'pg';
import { startLoop } from '../loop.js';
import { createChain } from './chain.js';
import { KeeperModule } from './keeper.module.js';
import { runKeeper } from './keeper.js';

await NestFactory.createApplicationContext(KeeperModule);
const logger = new Logger('Keeper');

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const intervalMs = Number(process.env.KEEPER_INTERVAL_MS ?? 3_000);
if (!Number.isInteger(intervalMs) || intervalMs < 1_000) {
  throw new Error('KEEPER_INTERVAL_MS must be an integer of at least 1000');
}

const server = new rpc.Server(env('RPC_URL'));
const pool = new pg.Pool({ connectionString: env('DATABASE_URL') });
// an idle connection dropping (Postgres restart) must not kill the process
pool.on('error', (error) => logger.error(error));
const chain = createChain(server, env('KEEPER_SECRET'), env('TRADING_ID'), env('ORACLE_ID'));

startLoop(() => runKeeper(chain, pool), intervalMs);

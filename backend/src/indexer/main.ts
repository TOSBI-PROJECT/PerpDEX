import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { rpc } from '@stellar/stellar-sdk';
import pg from 'pg';
import { startLoop } from '../loop.js';
import { runIndexer } from './indexer.js';
import { IndexerModule } from './indexer.module.js';

await NestFactory.createApplicationContext(IndexerModule);
const logger = new Logger('Indexer');

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const server = new rpc.Server(env('RPC_URL'));
const pool = new pg.Pool({ connectionString: env('DATABASE_URL') });
// an idle connection dropping (Postgres restart) must not kill the process
pool.on('error', (error) => logger.error(error));
const config = {
  contractIds: [env('TRADING_ID'), env('VAULT_ID')],
  startLedger: Number(env('START_LEDGER')),
};

startLoop(() => runIndexer(server, pool, config), 5_000);

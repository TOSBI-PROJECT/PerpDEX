import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { startLoop } from '../loop.js';
import { KeeperModule } from './keeper.module.js';

const intervalMs = Number(process.env.KEEPER_INTERVAL_MS ?? 30_000);
if (!Number.isInteger(intervalMs) || intervalMs < 1_000) {
  throw new Error('KEEPER_INTERVAL_MS must be an integer of at least 1000');
}

await NestFactory.createApplicationContext(KeeperModule);
const logger = new Logger('Keeper');

// Step 4.3 replaces this with the real run.
startLoop(async () => logger.log('tick'), intervalMs);

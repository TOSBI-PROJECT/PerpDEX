import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { startLoop } from '../loop.js';
import { IndexerModule } from './indexer.module.js';

await NestFactory.createApplicationContext(IndexerModule);
const logger = new Logger('Indexer');

// Step 4.2 replaces this with the real run.
startLoop(async () => logger.log('tick'), 5_000);

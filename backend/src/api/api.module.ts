import { DynamicModule, Module } from '@nestjs/common';
import pg from 'pg';
import { ApiController } from './api.controller.js';
import { ApiService, CHAIN, type Chain } from './api.service.js';

const down = async (): Promise<never> => { throw new Error('no chain'); };
const noChain: Chain = {vaultBalances: down, price: down, sideCap: down, usdcBalance: down, sendUsdc: down};

@Module({})
export class ApiModule {
    static register(pool: pg.Pool, chain: Chain = noChain): DynamicModule {
        return {
            module: ApiModule,
            controllers: [ApiController],
            providers: [{provide: pg.Pool, useValue: pool}, {provide: CHAIN, useValue: chain}, ApiService],
        }
    }
}

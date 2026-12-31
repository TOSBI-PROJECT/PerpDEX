import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Inject, NotFoundException, Param, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import { ApiService } from './api.service.js';

function checkTrader(trader: unknown): string {
    if (typeof trader !== 'string' || !StrKey.isValidEd25519PublicKey(trader)) {
        throw new BadRequestException({error: 'invalid trader'});
    }
    return trader;
}

function checkParam(value: unknown, pattern: RegExp, name: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !pattern.test(value)) {
        throw new BadRequestException({error: `invalid ${name}`});
    }
    return value;
}

const DB_DOWN = 'database unavailable';

// 400s pass through; anything else means the chain or the database could not be reached.
async function orUnavailable<T>(work: Promise<T>, message = 'rpc unavailable'): Promise<T> {
    try {
        return await work;
    } catch (error) {
        if (error instanceof HttpException) throw error;
        console.error(error);
        throw new ServiceUnavailableException({error: message});
    }
}

@Controller()
export class ApiController {
    constructor(@Inject(ApiService) private readonly api: ApiService){}

    @Get('health')
    async health() {
        const health = await this.api.health();
        const {indexer_lag_s: indexer, keeper_lag_s: keeper} = health;
        // null = never happened, or the database is down
        if (indexer === null || indexer > 120 || keeper === null || keeper > 120) {
            throw new ServiceUnavailableException(health);
        }
        return health;
    }

    @Get('vault')
    vault() {
        return orUnavailable(this.api.vault());
    }

    @Get('markets')
    markets() {
        return orUnavailable(this.api.markets());
    }

    @Post('faucet')
    @HttpCode(200)
    faucet(@Body('address') address: unknown) {
        if (typeof address !== 'string' || !StrKey.isValidEd25519PublicKey(address)) {
            throw new BadRequestException({error: 'invalid address'});
        }
        return orUnavailable(this.api.faucet(address));
    }

    @Get('pnl')
    pnl(@Query('trader') trader: unknown) {
        return orUnavailable(this.api.realizedPnl(checkTrader(trader)), DB_DOWN);
    }

    @Get('positions')
    positions(@Query('trader') trader: unknown, @Query('status') status: unknown, @Query('cursor') cursor: unknown) {
        return orUnavailable(this.api.listPositions({
            trader: checkTrader(trader),
            status: checkParam(status, /^(opened|closed|liquidated)$/, 'status'),
            cursor: checkParam(cursor, /^\d{1,18}$/, 'cursor'),
        }), DB_DOWN);
    }

    @Get('orders')
    orders(@Query('trader') trader: unknown, @Query('status') status: unknown, @Query('cursor') cursor: unknown) {
        return orUnavailable(this.api.listOrders({
            trader: checkTrader(trader),
            status: checkParam(status, /^(pending|executed|cancelled)$/, 'status'),
            cursor: checkParam(cursor, /^\d{1,18}$/, 'cursor'),
        }), DB_DOWN);
    }

    @Get('positions/:id')
    async position(@Param('id') id: string) {
        // anything that is not a number would make the database refuse the query
        const position = /^\d{1,18}$/.test(id) ? await orUnavailable(this.api.getPosition(id), DB_DOWN) : undefined;
        if (!position) throw new NotFoundException({error: `position not found`});
        return position;
    }
}


    
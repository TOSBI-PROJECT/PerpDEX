import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import pg from 'pg';

const PAGE_SIZE = 50;

// shortcut: scans chain_events for every row, add an index on (data->>'position_id') when it gets slow
export const POSITION_COLUMNS = `positions.*, (SELECT tx_hash FROM chain_events
    WHERE name = 'position_closed'
      -- events from before ids became u64 hold them as 64 hex characters
      AND data->>'position_id' IN (positions.id::text, lpad(to_hex(positions.id), 64, '0'))) AS close_tx_hash`;

type ListParams = {trader: string; status?: string; cursor?: string};

export type Asset = 'BTC' | 'ETH' | 'XLM';

export type Chain = {
    vaultBalances(): Promise<[bigint, bigint]>;
    price(asset: Asset): Promise<{price: bigint; timestamp: number}>;
    sideCap(): Promise<bigint>;
    usdcBalance(address: string): Promise<bigint | null>; // null: no trustline
    sendUsdc(address: string, amount: bigint): Promise<string>;
};
export const CHAIN = 'CHAIN';

// Keeps one result for 5 seconds; callers arriving together share it.
function cached<T>(load: () => Promise<T>) {
    let entry: {at: number; value: Promise<T>} | undefined;
    return () => {
        if (!entry || Date.now() - entry.at >= 5_000) {
            const value = load();
            // a failed read is not cached
            value.catch(() => { entry = undefined; });
            entry = {at: Date.now(), value};
        }
        return entry.value;
    };
}

@Injectable()
export class ApiService {
    constructor(@Inject(pg.Pool) private readonly db: pg.Pool, @Inject(CHAIN) private readonly chain: Chain){}

    private queue: Promise<unknown> = Promise.resolve();

    // One payment at a time, so the balance check also sees the payment before it.
    faucet(address: string) {
        const result = this.queue.then(async () => {
            const amount = 1_000n * 10_000_000n;
            const balance = await this.chain.usdcBalance(address);
            if (balance === null) throw new BadRequestException({error: 'no tUSDC trustline'});
            if (balance >= amount) throw new BadRequestException({error: 'address already holds 1,000 tUSDC or more'});
            return {hash: await this.chain.sendUsdc(address, amount)};
        });
        this.queue = result.catch(() => {});
        return result;
    }

    vault = cached(async () => {
        const [capital, reserved] = await this.chain.vaultBalances();
        return {capital: String(capital), reserved: String(reserved)};
    });

    markets = cached(async () => {
        const assets: Asset[] = ['BTC', 'ETH', 'XLM'];
        const [prices, sideCap, {rows}] = await Promise.all([
            Promise.all(assets.map((asset) => this.chain.price(asset))),
            this.chain.sideCap(),
            this.db.query(
                `SELECT asset,
                   coalesce(sum(notional) FILTER (WHERE direction = 'long'), 0) AS long,
                   coalesce(sum(notional) FILTER (WHERE direction = 'short'), 0) AS short
                 FROM positions WHERE status = 'opened' GROUP BY asset`,
            ),
        ]);
        return assets.map((asset, i) => {
            const open = rows.find((row) => row.asset === asset);
            return {
                asset,
                price: String(prices[i]!.price),
                price_time: new Date(prices[i]!.timestamp * 1000).toISOString(),
                long: open?.long ?? '0',
                short: open?.short ?? '0',
                side_cap: String(sideCap),
            };
        });
    });

    async listPositions({trader, status, cursor}: ListParams) {
        const {rows} = await this.db.query(
            `SELECT ${POSITION_COLUMNS} FROM positions
            WHERE trader = $1
            AND ($2::text IS NULL OR status = $2)
            AND ($3::bigint IS NULL OR (opened_at, id) < (SELECT opened_at, id FROM positions WHERE id = $3))
            ORDER BY opened_at DESC, id DESC
            LIMIT $4`,
            [trader, status, cursor, PAGE_SIZE + 1],
        );
        const items = rows.slice(0, PAGE_SIZE);
        const next_cursor = rows.length > PAGE_SIZE ? items.at(-1).id : null;
        return {items, next_cursor};
    }

    async listOrders({trader, status, cursor}: ListParams) {
        const {rows} = await this.db.query(
            `SELECT * FROM orders
            WHERE trader = $1
            AND ($2::text IS NULL OR status = $2)
            AND ($3::bigint IS NULL OR (placed_at, id) < (SELECT placed_at, id FROM orders WHERE id = $3))
            ORDER BY placed_at DESC, id DESC
            LIMIT $4`,
            [trader, status, cursor, PAGE_SIZE + 1],
        );
        const items = rows.slice(0, PAGE_SIZE);
        const next_cursor = rows.length > PAGE_SIZE ? items.at(-1).id : null;
        return {items, next_cursor};
    }

    async realizedPnl(trader: string) {
        const {rows} = await this.db.query(
            `SELECT
                coalesce(sum(net) FILTER (WHERE closed_at >= now() - interval '7 days'), 0) AS d7,
                coalesce(sum(net) FILTER (WHERE closed_at >= now() - interval '30 days'), 0) AS d30,
                coalesce(sum(net) FILTER (WHERE closed_at >= now() - interval '90 days'), 0) AS d90,
                coalesce(sum(net) FILTER (WHERE closed_at >= now() - interval '180 days'), 0) AS d180,
                coalesce(sum(net) FILTER (WHERE closed_at >= now() - interval '365 days'), 0) AS d365,
                coalesce(sum(net), 0) AS "all"
            FROM (
                SELECT closed_at, payout - collateral - div(notional + 999, 1000) AS net
                FROM positions
                WHERE trader = $1 AND status <> 'opened'
            ) AS closed`,
             [trader],
        );
        return rows[0];
    }

    async getPosition(id: string) {
        const {rows} = await this.db.query(`SELECT ${POSITION_COLUMNS} FROM positions WHERE id = $1`, [id]);
        return rows[0];
    }

    async health() {
        try {
            const {rows} = await this.db.query(
                `SELECT
                   (SELECT floor(extract(epoch FROM now() - caught_up_at))::int FROM indexer_cursor) AS indexer_lag_s,
                   (SELECT floor(extract(epoch FROM now() - last_run))::int FROM keeper_heartbeat) AS keeper_lag_s`,
            );
            return {database: 'ok', ...rows[0]};
        } catch (error) {
            console.error(error);
            return {database: 'error', indexer_lag_s: null, keeper_lag_s: null};
        }
    }
}

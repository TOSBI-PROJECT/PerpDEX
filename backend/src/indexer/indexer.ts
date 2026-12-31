import { scValToNative, type rpc } from "@stellar/stellar-sdk";
import type pg from "pg";

export const PAGE_SIZE = 100;

type Source = Pick<rpc.Server, 'getEvents' | 'getHealth'>;
type Config = { contractIds: string[]; startLedger: number };

const ledgerOf = (cursor: string) => Number(BigInt(cursor.split('-')[0]!) >> 32n);

function decode(event: rpc.Api.EventResponse) {
    const name = scValToNative(event.topic[0]!) as string;
    const data = scValToNative(event.value);
    const json = JSON.stringify(data, function (this: any, key, value) {
        const raw = this[key];
        if (raw instanceof Uint8Array) return Buffer.from(raw).toString('hex');
        return typeof value === 'bigint' ? value.toString() : value;
    });
    return { name, json };
}

async function readFrom(server: Source, db: pg.Pool, startLedger: number) {
    const { rows } = await db.query('SELECT cursor FROM indexer_cursor');
    if (rows[0]) return { cursor: rows[0].cursor as string };
    const { oldestLedger } = await server.getHealth();
    if (startLedger < oldestLedger) {
        console.warn(`START_LEDGER ${startLedger} is gone, starting at ${oldestLedger}`);
        return { startLedger: oldestLedger };
    }
    return { startLedger };
}

async function insert(client: pg.PoolClient, name: string, data: any, at: string) {
    if (name === 'position_opened') {
        await client.query(
            `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity, entry_price, status, opened_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'opened', $10)`,
            [data.position_id, data.trader, data.asset, data.direction === 0 ? 'long' : 'short', data.collateral, data.leverage, data.notional, data.quantity, data.entry_price, at],
        );
    }
    if (name === 'position_closed') {
        const reason = ['manual', 'take_profit', 'stop_loss', 'liquidation'];
        const liquidated = data.reason === 3;
        await client.query(
            `UPDATE positions
            SET status = $2, close_reason = $3, close_price = $4, pnl = $5, payout = $6, closed_at = $7
            WHERE id = $1`,
            [data.position_id, liquidated ? 'liquidated' : 'closed', reason[data.reason], data.close_price, data.pnl, data.payout, at]
        );
    }
    if (name === 'tp_sl_updated') {
        await client.query(
            `UPDATE positions
            SET take_profit = $2, stop_loss = $3
            WHERE id = $1`,
            [data.position_id, data.take_profit, data.stop_loss]
        );
    }
    if (name === 'order_setted') {
        await client.query(
            `INSERT INTO orders (id, trader, asset, direction, collateral, leverage, limit_price, status, placed_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
            [data.order_id, data.trader, data.asset, data.direction === 0 ? 'long' : 'short', data.collateral, data.leverage, data.limit_price, at, at],
        );
    }
    if (name === 'order_cancelled') {
        await client.query(
            `UPDATE orders
            SET status = $2, updated_at = $3
            WHERE id = $1`,
            [data.order_id, 'cancelled', at]
        );
    }
    if (name === 'order_executed') {
        await client.query(
            `UPDATE orders
            SET status = $2, position_id = $3, updated_at = $4
            WHERE id = $1`,
            [data.order_id, 'executed', data.position_id, at]
        );
    }
}

export async function runIndexer(server: Source, db: pg.Pool, config: Config) {
    for (; ;) {
        const page = await server.getEvents({
            filters: [{ type: 'contract', contractIds: config.contractIds }],
            limit: PAGE_SIZE,
            ...(await readFrom(server, db, config.startLedger)),
        });
        const ledger = ledgerOf(page.cursor);
        const caughtUp = page.events.length < PAGE_SIZE && ledger >= page.latestLedger;
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            for (const event of page.events) {
                const { name, json } = decode(event);
                const data_event = await client.query(
                    `INSERT INTO chain_events (event_id, contract_id, name, ledger, tx_hash, data, closed_at)
                    VALUES ($1, $2, $3, $4, $5, $6, $7)
                    ON CONFLICT (event_id) DO NOTHING`,
                    [event.id, String(event.contractId), name, event.ledger, event.txHash, json, event.ledgerClosedAt],
                );
                if (data_event.rowCount === 1) {
                    const data = JSON.parse(json);
                    // Events from before the u64 ids carry 32 bytes (64 hex characters). chain_events keeps them as published.
                    if (data.position_id?.length === 64) data.position_id = BigInt(`0x${data.position_id}`).toString();
                    await insert(client, name, data, event.ledgerClosedAt);
                    if (data.position_id) await client.query(
                        `SELECT pg_notify($1, $2)`,
                        ['positions', data.position_id]
                    );
                    if (data.order_id) await client.query(
                        `SELECT pg_notify($1, $2)`,
                        ['orders', data.order_id]
                    );
                }
            }
            await client.query(
                `INSERT INTO indexer_cursor (cursor, ledger, caught_up_at)
                    VALUES ($1, $2, CASE WHEN $3::boolean THEN now() END)
                    ON CONFLICT (id) DO UPDATE SET cursor = $1, ledger = $2, caught_up_at = CASE WHEN $3::boolean THEN now() ELSE indexer_cursor.caught_up_at END`,
                [page.cursor, ledger, caughtUp],
            );
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
        if (caughtUp) return;
    }
}
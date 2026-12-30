import type pg from 'pg';

export type Asset = 'XLM' | 'BTC' | 'ETH';
export type Action = 'liquidate' | 'execute_tp_sl' | 'execute_limit';

export type Chain = {
    price(asset: Asset): Promise<{ price: bigint; timestamp: number}>;
    call(action: Action, id: string): Promise<string>;
};

async function readPrices(chain: Chain) {
    const prices = new Map<Asset, bigint>();
    for (const asset of ['XLM', 'BTC', 'ETH'] as const) {
        try {
            const {price, timestamp} = await chain.price(asset);
            if (Date.now() / 1000 - timestamp <= 600) prices.set(asset, price);
        } catch (error) {
            console.error(error);
        }
    }
    return prices;
}

async function findWork(db: pg.Pool, prices: Map<Asset, bigint>) {
    const market = [[...prices.keys()], [...prices.values()].map(String)];
    const work: {action: Action, id: string}[] = [];

    const liquidations = await db.query(
        `SELECT p.id FROM positions p
        JOIN unnest($1::text[], $2::numeric[]) AS m(asset, price) ON m.asset = p.asset
        WHERE p.status = 'opened' AND floor(p.notional * (m.price - p.entry_price) 
                * CASE p.direction WHEN 'long' THEN 1 ELSE -1 END
                / p.entry_price) * 10 <= -p.collateral * 9`,
        market,
    );
    for (const row of liquidations.rows) {
        work.push({action: 'liquidate', id: row.id});
    }

    const TpSl = await db.query(
        `SELECT p.id FROM positions p
        JOIN unnest($1::text[], $2::numeric[]) AS m(asset, price) ON m.asset = p.asset
        WHERE p.status = 'opened'
        AND CASE p.direction WHEN 'long'
            THEN m.price >= p.take_profit OR m.price <= p.stop_loss
            ELSE m.price <= p.take_profit OR m.price >= p.stop_loss
        END`,
        market,
    );
    const liquidating = new Set(work.map((item) => item.id));
    for (const row of TpSl.rows) {
        if (!liquidating.has(row.id)) work.push({action: 'execute_tp_sl', id: row.id});
    }

    const limits = await db.query(
        `SELECT o.id FROM orders o
        JOIN unnest($1::text[], $2::numeric[]) AS m(asset, price) ON m.asset = o.asset
        LEFT JOIN LATERAL (
            SELECT count(*) AS failures, max(created_at) AS last
            FROM keeper_attempts
            WHERE action = 'execute_limit' AND target_id = o.id::text AND outcome = 'failed' 
            AND error NOT LIKE '%Error(Contract, #12)%'
        ) f ON true
        WHERE o.status = 'pending' AND CASE o.direction WHEN 'long'
            THEN m.price <= o.limit_price
            ELSE m.price >= o.limit_price
        END
        AND (f.failures = 0 OR f.last <= now() - make_interval(secs => LEAST(30 * power(2, LEAST(f.failures - 1, 5)), 900)))`,
        market,
    );
    for (const row of limits.rows) work.push({action: 'execute_limit', id: row.id});

    return work;
}

export async function runKeeper(chain: Chain, db: pg.Pool) {
    const beat = () => db.query(
        `INSERT INTO keeper_heartbeat (last_run) VALUES (now())
        ON CONFLICT (id) DO UPDATE SET last_run = now()`,
    );
    await beat();
    const work = await findWork(db, await readPrices(chain));
    for (const {action, id} of work) {
        let hash: string | null = null;
        let error: string | null = null;
        try {
            hash = await chain.call(action, id);
        } catch (e) {
            error = String(e).slice(0, 400);
        }
        await db.query(
            `INSERT INTO keeper_attempts (action, target_id, outcome, tx_hash, error)
            VALUES ($1, $2, $3, $4, $5)`,
            [action, id, error === null ? 'success' : 'failed', hash, error],
        );
        await beat();
    };
}
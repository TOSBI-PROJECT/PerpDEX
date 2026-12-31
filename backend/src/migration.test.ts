import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.DATABASE_URL ?? 'postgres://perpdex:perpdex@localhost:5433/perpdex';
const pool = new pg.Pool({ connectionString: url, options: '-c search_path=test_migration', max: 1 });
afterAll(() => pool.end());

const sql = (name: string) =>
  readFileSync(new URL(`../../database/migrations/${name}.sql`, import.meta.url), 'utf8').split('-- Down Migration');

const HEX = '00'.repeat(30) + '011a'; // position 282

describe('0002_position_id_bigint', () => {
  it('turns stored hex ids into numbers, and back', async () => {
    await pool.query('DROP SCHEMA IF EXISTS test_migration CASCADE; CREATE SCHEMA test_migration');
    await pool.query(sql('0001_init')[0]!);
    await pool.query(
      `INSERT INTO positions (id, trader, asset, direction, collateral, leverage, notional, quantity, entry_price, status, opened_at)
       VALUES ('${HEX}', 'GA', 'XLM', 'long', 1, 1, 1, 1, 1, 'opened', now());
       INSERT INTO orders VALUES (282, 'GA', 'XLM', 'long', 1, 1, 1, 'executed', '${HEX}', now(), now());
       INSERT INTO keeper_attempts (action, target_id, outcome) VALUES ('liquidate', '${HEX}', 'failed'), ('execute_limit', '282', 'failed')`,
    );
    const ids = async () => (await pool.query(
      `SELECT (SELECT id::text FROM positions) AS position, (SELECT position_id::text FROM orders) AS ordered,
              array_agg(target_id ORDER BY k.id) AS targets FROM keeper_attempts k`,
    )).rows[0];
    const [up, down] = sql('0002_position_id_bigint');

    await pool.query(up!);
    expect(await ids()).toEqual({ position: '282', ordered: '282', targets: ['282', '282'] });

    await pool.query(down!);
    expect(await ids()).toEqual({ position: HEX, ordered: HEX, targets: [HEX, '282'] });
  });
});

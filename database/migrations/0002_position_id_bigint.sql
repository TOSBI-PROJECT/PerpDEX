-- Up Migration

-- The old 32-byte id was a counter in its last 8 bytes, so the last 16 hex characters are the number.
-- chain_events keeps the hex: it is the raw log of what the old contract published.
ALTER TABLE orders DROP CONSTRAINT orders_position_id_fkey;
ALTER TABLE positions ALTER COLUMN id TYPE BIGINT USING ('x' || right(id, 16))::bit(64)::bigint;
ALTER TABLE orders ALTER COLUMN position_id TYPE BIGINT USING ('x' || right(position_id, 16))::bit(64)::bigint;
ALTER TABLE orders ADD FOREIGN KEY (position_id) REFERENCES positions (id);
UPDATE keeper_attempts SET target_id = ('x' || right(target_id, 16))::bit(64)::bigint::text
  WHERE action <> 'execute_limit';

-- Down Migration

ALTER TABLE orders DROP CONSTRAINT orders_position_id_fkey;
ALTER TABLE positions ALTER COLUMN id TYPE TEXT USING lpad(to_hex(id), 64, '0');
ALTER TABLE orders ALTER COLUMN position_id TYPE TEXT USING lpad(to_hex(position_id), 64, '0');
ALTER TABLE orders ADD FOREIGN KEY (position_id) REFERENCES positions (id);
UPDATE keeper_attempts SET target_id = lpad(to_hex(target_id::bigint), 64, '0')
  WHERE action <> 'execute_limit';

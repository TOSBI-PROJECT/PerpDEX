# Indexer and keeper

**Proposed**, except loop timing and anything that cites a `D-n`.

## Loops (approved)

Each process waits only after a run has finished (`setTimeout`, not
`setInterval`), so runs never overlap. The indexer waits 5 seconds, the keeper 3
seconds (configurable).

## Indexer

1. Read the cursor. On the first run, start at `START_LEDGER`, the deployment
   ledger. If the RPC no longer holds it, start at its oldest ledger and log a
   warning (D-17).
2. Fetch `trading` and `vault` events after the cursor.
3. In one database transaction: insert into `chain_events` with
   `ON CONFLICT DO NOTHING`, apply only the new events to `positions` and
   `orders`, save the cursor, and `NOTIFY` the changed ids.
4. If the RPC returns a full page, read the next one at once. When nothing newer
   is left, set `caught_up_at`, even if there were no events (D-17).

- A page that is not full does not prove the indexer has caught up: one call
  scans at most 10,000 ledgers (`LedgerScanLimit` in the stellar-rpc source, not
  in its docs). It has caught up only when the page is not full **and** the
  returned cursor's ledger is at or past `latestLedger`.
- Replaying the same events changes nothing.
- The RPC keeps events for about 7 days by default. If a saved cursor is older,
  stop and alert; do not skip silently.
- Positions opened before the first ledger read stay unknown to the backend, so
  close test positions before the first run.

## Keeper

Each run:

1. Update `keeper_heartbeat`, and again after each transaction, so a long run does
   not look dead.
2. Read each market's price from Reflector. Skip a market whose price is older
   than 10 minutes.
3. Select work from the database, in this order: liquidations, TP/SL, limit orders
   (D-16).
4. Simulate each call, then submit one at a time (one account, one sequence
   number). Record each attempt in `keeper_attempts`.

- A failed liquidation or TP/SL is tried again on the next run. A failing limit
  order waits 30 s, doubling up to 15 minutes (D-16). A
  `TriggerNotReached` failure (the price moved before the call) is recorded but
  does not count towards that wait.
- A call that fails simulation is not sent, so it costs no fee.
- The contract re-checks every condition, so a stale row only causes a rejected
  call, never a wrong payment.
- The keeper key only pays fees. Anyone can make the same calls.

## Failure handling

- Each process restarts on its own. On Railway the three share one service under a
  process manager, PM2 (`pm2-runtime`), and a container restart takes all three
  down.
- The keeper sees only what the indexer wrote. **If the indexer stops, new
  positions and orders are not liquidated or executed.**
- A GitHub Actions workflow calls `/health` ([api.md](api.md)) every 5 minutes and
  fails on an error, which emails us (D-7). Add it once the API runs on Railway.

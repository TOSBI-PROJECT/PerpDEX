# API

**Proposed.** Read-only except the faucet. The website signs and submits
transactions itself with the trader's wallet. All data is public on-chain, so
there is no login.

## Conventions

- JSON. Amounts and prices are strings of the raw 7-decimal integer.
- Times are ISO-8601 UTC.
- `400` bad input, `404` unknown id, `503` database or RPC unavailable.
- Errors: `{ "error": "<message>" }`.
- CORS allows one origin, the website: `WEB_ORIGIN`, default `http://localhost:3001` (D-22).

## REST

| Route | Does |
| --- | --- |
| `GET /markets` | Markets with last price, price time, exposure per side, side cap |
| `GET /positions?trader=&status=&cursor=` | Positions, newest first |
| `GET /positions/:id` | One position |
| `GET /orders?trader=&status=&cursor=` | Limit orders, newest first |
| `GET /pnl?trader=` | Realized PnL: `{ d7, d30, d90, d180, d365, all }` |
| `GET /vault` | Vault `capital` and `reserved`, read from `balances()` |
| `GET /health` | Indexer lag, keeper last run, database status |
| `POST /faucet` with `{ "address": "G…" }` | Sends 1,000 test tUSDC |

- List routes require `trader` and return 50 items per page. A `limit` parameter
  is reconsidered after the frontend is built.
- List routes answer `{ "items": [...], "next_cursor": "<id>" or null }`. Field
  names are the column names. `cursor` is the last `id` of the previous page.
- `/pnl` sums `payout - collateral - open fee` over closed positions, by
  `closed_at`; `dN` is the last N days. The open fee is 0.1% of `notional`,
  rounded up.
- `/vault` caches the RPC result in memory for 5 seconds; nothing is stored in
  the database.
- `/health` answers `503` when the indexer lag (age of `caught_up_at`) is over 2
  minutes, it has never caught up, or the keeper has not run for 2 minutes.
  `200` and `503` have the same body, not `{ "error" }`:
  `{ "database": "ok" | "error", "indexer_lag_s", "keeper_lag_s" }`, whole seconds,
  `null` when it has never happened or the database is down.
- `/faucet` answers `400` when the address has no tUSDC trustline or already holds
  1,000 or more. It pays from one account, so send payments one at a time.
  Success is `200` with `{ "hash": "<transaction hash>" }`.
- `/markets` answers `[{ asset, price, price_time, long, short, side_cap }]`, cached
  like `/vault`. `long` and `short` sum open `notional` in the database; `side_cap`
  is read from the `trading` instance storage.

## WebSocket

Connect to `/ws?trader=G...`. The server sends:

```json
{ "type": "position", "data": { "id": "…", "status": "opened" } }
{ "type": "order", "data": { "id": "12", "status": "executed" } }
```

`data` has the same shape as the REST object. There is no message replay: after a
reconnect the client subscribes first, then reloads over REST.

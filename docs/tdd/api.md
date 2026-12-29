# API

**Proposed.** Read-only except the faucet. The website signs and submits
transactions itself with the trader's wallet. All data is public on-chain, so
there is no login.

## Conventions

- JSON. Amounts and prices are strings of the raw 7-decimal integer.
- Times are ISO-8601 UTC.
- `400` bad input, `404` unknown id, `503` database or RPC unavailable.
- Errors: `{ "error": "<message>" }`.

## REST

| Route | Does |
| --- | --- |
| `GET /markets` | Markets with last price, price time, exposure per side, side cap |
| `GET /positions?trader=&status=&cursor=&limit=` | Positions, newest first |
| `GET /positions/:id` | One position |
| `GET /orders?trader=&status=&cursor=&limit=` | Limit orders, newest first |
| `GET /vault` | Vault `capital` and `reserved`, read from `balances()` |
| `GET /health` | Indexer lag, keeper last run, database status |
| `POST /faucet` with `{ "address": "G…" }` | Sends 1,000 test tUSDC |

- List routes require `trader`; `limit` is 1 to 200, default 50.
- `/vault` caches the RPC result in memory for 5 seconds; nothing is stored in
  the database.
- `/health` answers `503` when the indexer lag (age of `caught_up_at`) is over 2
  minutes, it has never caught up, or the keeper has not run for 2 minutes.
- `/faucet` answers `400` when the address has no tUSDC trustline or already holds
  1,000 or more. It pays from one account, so send payments one at a time.

## WebSocket

Connect to `/ws?trader=G...`. The server sends:

```json
{ "type": "position", "data": { "id": "…", "status": "opened" } }
{ "type": "order", "data": { "id": "12", "status": "executed" } }
```

`data` has the same shape as the REST object. There is no message replay: after a
reconnect the client subscribes first, then reloads over REST.

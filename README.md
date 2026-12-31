# PerpDEX (Nova)

A perpetual futures exchange on the Stellar **testnet**. Traders go long or short on
XLM, BTC and ETH with up to 20x leverage, collateralised in test tUSDC.

This is a testnet project: the tokens have no value and the contracts are not audited.

- Website: <https://frontend-production-924e69ee.up.railway.app>
- API health: <https://backend-production-72cb920a.up.railway.app/health>

## Try it

1. Install the [Freighter](https://www.freighter.app/) browser extension and switch it to **Testnet**.
2. Open the website on a desktop browser and connect the wallet.
3. Get test tUSDC from the site, then open a position.

## Features

- Market and limit orders, take profit and stop loss, liquidation
- Leverage 1x to 20x, at least 10 tUSDC collateral per trade
- Prices from the [Reflector](https://reflector.network/) oracle
- Portfolio with trade history and PnL, vault statistics
- Optional position protection through [TOSBI](https://github.com/TOSBI-PROJECT)

The candle chart shows Binance data for reference only; trades use the oracle price.

## How it works

All rules for money live in two Soroban contracts. The backend records, triggers and
serves data; it never holds a trader's key.

```mermaid
flowchart LR
    Web["Website"] -- "signed trades" --> Trading["trading"]
    Trading -- "reserve / settle" --> Vault["vault"]
    Trading -- "price" --> Oracle["Reflector"]
    Trading -- "events" --> Indexer["indexer"]
    Indexer --> DB[("PostgreSQL")]
    DB --> Keeper["keeper"]
    Keeper -- "trigger tx" --> Trading
    DB -- "LISTEN/NOTIFY" --> API["api"]
    Web -- "REST, faucet" --> API
    API -- "WebSocket" --> Web
```

| Component | Tech | Role |
| --- | --- | --- |
| `trading` | Soroban (Rust) | Positions, orders, collateral, price checks |
| `vault` | Soroban (Rust) | Holds its own funds, sets money aside, pays profit |
| `indexer` | NestJS | Copies contract events into PostgreSQL |
| `keeper` | NestJS | Triggers limit orders, TP/SL and liquidations |
| `api` | NestJS | REST, WebSocket, tUSDC faucet |
| Website | Next.js | Wallet connection and trading |

### Testnet contracts

| Contract | Id |
| --- | --- |
| `trading` | `CDURJB5PFFLXFB6ZKEMJHV2RQLZIKB2LGBGO645QDREJBB63UKQL7HSC` |
| `vault` | `CCFM2WO556J3MY3EKE3P2UOFTH4ZZIOGAIRXFYJIBBWPYJW3QTYAZGDI` |
| Reflector oracle | `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63` |

## Repository layout

```text
contracts/   vault and trading contracts
database/    SQL migrations (node-pg-migrate)
backend/     one NestJS codebase: api, indexer, keeper
frontend/    Next.js website
scripts/     testnet deployment
docs/tdd/    technical design
```

## Run locally

Requirements: Node 24, Docker. For the contracts also Rust with the `wasm32v1-none`
target and the Stellar CLI.

Create `.dev.vars` in the repository root (it is gitignored):

```ini
RPC_URL=https://soroban-testnet.stellar.org
DATABASE_URL=postgres://perpdex:perpdex@localhost:5433/perpdex
VAULT_ID=
TRADING_ID=
ORACLE_ID=
START_LEDGER=
KEEPER_SECRET=
FAUCET_SECRET=
```

- `START_LEDGER` is the ledger the indexer starts from. The RPC keeps about 7 days of
  events.
- `FAUCET_SECRET` is the key of the tUSDC issuer.
- To use your own contracts, see [Deploy the contracts](#deploy-the-contracts).

Database:

```sh
docker compose up -d
cd database
npm ci
npm run up
```

Backend, one terminal per process:

```sh
cd backend
npm ci
npm run build
npm run start:api      # http://localhost:3000
npm run start:indexer
npm run start:keeper
```

Do not run a second keeper with the key of one that is already running: their
transactions collide.

Website:

```sh
cd frontend
npm ci
npm run dev            # http://localhost:3001
```

The website uses the local API by default. Set `NEXT_PUBLIC_API_URL` to change it, and
`WEB_ORIGIN` on the API to the website's address.

## Tests

| Part | Command | Needs |
| --- | --- | --- |
| Contracts | `stellar contract build && cargo test` | |
| Backend | `cd backend && npm test` | the local database |
| Website | `cd frontend && npm test` | |
| End to end | `cd frontend && npm run test:e2e` | the local backend; trades on testnet |

## Deploy the contracts

`scripts/deploy.sh` creates the admin and keeper accounts, builds and deploys the
contracts, funds the vault and writes the ids and keys to `.dev.vars`. It uses TOSBI's
tUSDC, so it needs the issuer key imported as the CLI identity `tosbi-demo-issuer`.

## Hosting

The backend and the website run as two Railway services that deploy from `main`. The
three backend processes share one service under PM2 (`backend/ecosystem.config.cjs`),
next to a Railway PostgreSQL database.

## Design documents

See [`docs/tdd/`](docs/tdd/README.md).

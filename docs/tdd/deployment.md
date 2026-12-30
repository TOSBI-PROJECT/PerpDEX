# Deployment and operations

Stellar testnet only. **Proposed**, except hosting and anything that cites a `D-n`.

## Hosting (D-10, approved)

- Develop with Docker Compose. Deploy to Railway when the backend works.
- The free plan allows 3 services, so `api`, `indexer` and `keeper` run as three
  processes in one service, next to PostgreSQL.
- Measure cost for one week. If the monthly 5 USD credit is not enough, pay for
  Hobby or run locally behind a tunnel.
- Do not create the account early: the 30-day trial starts then.
- Website hosting is not decided.

## Roles

| Role | Does |
| --- | --- |
| Admin | `set_trading`, `deposit`, `withdraw` on the vault; upgrades of `trading` |
| Keeper | Pays fees for trigger transactions; no special rights |
| Token issuer | `tosbi`'s issuer of test tUSDC; the faucet signs with its key |
| `tosbi` admin | Adds our `trading` address to `tosbi`'s vault |

## Deploy

1. Import `tosbi`'s issuer key once (`stellar keys add tosbi-demo-issuer --secret-key`),
   then run `scripts/deploy.sh`. It creates and funds the admin and keeper accounts;
   the admin adds a trustline and receives 600,000 tUSDC (D-9). The Stellar Asset
   Contract already exists.
2. `stellar contract build`
3. Deploy `vault(admin, token)`.
4. Deploy `trading(admin, token, vault, oracle, side_cap)` with `side_cap` = 100,000 tUSDC
   (one value, applied to each market and side). Note the ledger of the first
   contract deployment as `START_LEDGER`.
5. `vault.set_trading(trading)`, then `vault.deposit` 600,000 tUSDC.
6. Run one open and close with a real Reflector price.

- Traders get tUSDC from our faucet: 1,000 per request, only below a 1,000 balance.
- Reflector testnet, as listed in the `tosbi` TDD:
  `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`.
- `trading` is upgraded through its 5-minute timelock (D-21) and keeps its
  address and positions. `vault` has no upgrade path.

## Website

Local only for now. With the backend running: `npm ci` and `npm run dev` in
`frontend/`, then open `http://localhost:3001` with Freighter set to Testnet.
`NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_RPC_URL` and `NEXT_PUBLIC_TRADING_ID` override
the testnet defaults in `src/lib/config.ts`.

## Integrating `tosbi` (plan phase 6)

`tosbi` integrates with PerpDEX, not the other way round. Once PerpDEX is built:

- Add our `trading` address to its vault through its `Change::Perpdex` timelock.
  A vault's token is fixed, so deploy it again if it does not use this tUSDC.
- Change its worker: it quotes for one exchange only (`PERPDEX_ID` in
  `pricer/src/worker.ts`) and names the token (`ASSET_ISSUER`).
- Change its demo: the open and close buttons call functions only the mock has.

## Secrets and configuration

| Name | Use |
| --- | --- |
| `KEEPER_SECRET` | Keeper signing key |
| `FAUCET_SECRET` | `tosbi`'s issuer key, used by the faucet in `api` (D-20) |
| `DATABASE_URL` | PostgreSQL |
| `RPC_URL`, `NETWORK_PASSPHRASE` | Stellar RPC |
| `TRADING_ID`, `VAULT_ID`, `ORACLE_ID` | Contract ids |
| `START_LEDGER` | First ledger the indexer reads (D-17) |
| `WEB_ORIGIN` | Website origin the api allows (default `http://localhost:3001`) |

Secrets live in environment variables and are never committed. The admin key is
never on the backend.

`scripts/deploy.sh` writes the contract ids and the admin, keeper and faucet keys to
`.dev.vars` (gitignored, approved 2026-12-29). To move to another machine, copy that
file by hand and run the script: it restores the keys and aliases.

## Monitoring

- Sent by the health workflow (D-7): indexer lag over 2 minutes, no keeper run for
  2 minutes.
- Later, nothing sends these yet: repeated failures on one target, Reflector price
  older than 10 minutes, low free vault funds, low keeper XLM balance.

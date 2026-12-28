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
| Token issuer | Issues test tUSDC; the faucet signs with its key |
| `tosbi` admin | Deploys `tosbi`'s vault again with our token and `trading` address |

## Deploy

1. Create and fund the issuer, admin and keeper accounts. Issue the asset `tUSDC`
   from the issuer (D-9) and deploy its Stellar Asset Contract. The admin account
   adds a trustline and receives 600,000 tUSDC.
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

## Integrating `tosbi` (plan phase 6)

`tosbi` integrates with PerpDEX, not the other way round. Once PerpDEX is built:

- Deploy its vault again: the token is fixed at deployment. Use our tUSDC and put
  our `trading` address in the PerpDEX list.
- Change its worker: it quotes for one exchange only (`PERPDEX_ID` in
  `pricer/src/worker.ts`) and names the token (`ASSET_ISSUER`).
- Change its demo: the open and close buttons call functions only the mock has.

## Secrets and configuration

| Name | Use |
| --- | --- |
| `KEEPER_SECRET` | Keeper signing key |
| `FAUCET_SECRET` | Issuer key, used by the faucet in `api` (D-20) |
| `DATABASE_URL` | PostgreSQL |
| `RPC_URL`, `NETWORK_PASSPHRASE` | Stellar RPC |
| `TRADING_ID`, `VAULT_ID`, `ORACLE_ID` | Contract ids |
| `START_LEDGER` | First ledger the indexer reads (D-17) |

Secrets live in environment variables and are never committed. The admin key stays
in the Stellar CLI keystore, not on the backend.

## Monitoring

- Sent by the health workflow (D-7): indexer lag over 2 minutes, no keeper run for
  2 minutes.
- Later, nothing sends these yet: repeated failures on one target, Reflector price
  older than 10 minutes, low free vault funds, low keeper XLM balance.

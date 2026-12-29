# Architecture

All rules for trading money live in two Soroban contracts. The backend records,
triggers, serves and hands out test tUSDC; it never holds a trader's key.

## Components

| Component | Tech | Role |
| --- | --- | --- |
| `trading` | Soroban (Rust) | Positions, orders, collateral, price checks |
| `vault` | Soroban (Rust) | Holds its own funds, sets money aside, pays profit |
| Reflector | External, SEP-40 | Prices (14 decimals, rescaled to 7) |
| `indexer` | NestJS | Copies contract events into PostgreSQL |
| `keeper` | NestJS | Triggers limit orders, TP/SL, liquidations |
| `api` | NestJS | REST, WebSocket, tUSDC faucet |
| Website | Next.js | Wallet connect, trading, positions |
| Database | PostgreSQL | A copy of chain state; the chain wins on conflict |

`indexer`, `keeper` and `api` are one codebase run as three processes. No Redis.

## Repository layout

```text
contracts/
  vault/src/          lib.rs, test.rs
  trading/src/        lib.rs, types.rs, price.rs, math.rs, test.rs
database/             its own package: migrations/*.sql, node-pg-migrate
backend/              one NestJS codebase, one main.ts per process
  src/api/
  src/indexer/
  src/keeper/
frontend/             Next.js
scripts/              deploy
.github/workflows/    CI
docs/tdd/
```

- Create a file or folder only in the step that needs it.
- Name files after the domain (`price`, `math`), not `utils` or `helpers`.
- Split a file, or move tests into `src/test/`, only when it gets hard to read.
- No generator boilerplate (per-contract `Makefile`, template `README.md`, sample
  code).

## Who calls whom

```mermaid
flowchart LR
    Web["Website"] -- "signed trades" --> Trading["trading"]
    Trading -- "reserve / settle" --> Vault["vault"]
    Trading -- "price" --> Oracle["Reflector"]
    Tosbi["tosbi"] -- "get_position" --> Trading
    Trading -- "events" --> Indexer["indexer"]
    Indexer --> DB[("PostgreSQL")]
    DB --> Keeper["keeper"]
    Keeper -- "trigger tx" --> Trading
    DB -- "LISTEN/NOTIFY" --> API["api"]
    Web -- "REST, faucet" --> API
    API -- "WebSocket" --> Web
```

## Money custody

- `trading` holds the collateral of open positions, and the collateral and
  opening fee of pending limit orders.
- `vault` holds only its own money and pays profit straight to the trader.
- Opening a position sets aside the largest possible profit (the notional) in the
  vault. Without enough free money the position cannot open.

## Flows

### Open a position

```mermaid
sequenceDiagram
    actor Trader
    participant T as trading
    participant O as Reflector
    participant V as vault
    Trader->>T: open_position
    T->>O: get price
    O-->>T: price, time
    T->>T: check price age, acceptable price, side cap
    Trader->>T: collateral + opening fee
    T->>V: opening fee
    T->>V: reserve(notional)
    T-->>Trader: position id
```

Any failed check aborts the transaction; no money moves.

### Close and TP/SL

```mermaid
sequenceDiagram
    actor Trader
    participant T as trading
    participant V as vault
    Trader->>T: close_position
    T->>T: price, profit or loss, fee
    alt profit
        T->>Trader: collateral - closing fee
        T->>V: closing fee
        T->>V: settle(trader, notional, profit)
        V->>Trader: profit
    else loss
        T->>Trader: remainder after loss and fee
        T->>V: loss + fee
        T->>V: settle(trader, notional, 0)
    end
```

TP/SL is the same flow, triggered by anyone once the price is reached.

### Limit order

```mermaid
sequenceDiagram
    actor Trader
    participant T as trading
    participant K as keeper
    participant V as vault
    Trader->>T: limit_order, collateral + opening fee
    T->>T: hold both, order pending
    loop every 30 s
        K->>K: price reached?
    end
    K->>T: execute_limit
    T->>T: check price again
    T->>V: opening fee
    T->>V: reserve(notional)
```

A failed execution leaves the order pending; the trader can cancel and get the
money back.

### Liquidation

The keeper calls `liquidate`. `trading` checks the 90% loss, sends all the
collateral to the vault and calls `settle(trader, notional, 0)`.

### Live updates

The indexer saves events and sends `NOTIFY` in one database transaction. `api`
reads the new rows and pushes them over WebSocket. After a dropped connection the
website reconnects first, then reloads.

# Testing

**Proposed.** Test first: write the failing test, then the smallest code that
passes it.

| Layer | Tool | Runs against |
| --- | --- | --- |
| Contracts | `cargo test` | Soroban test env with a mock oracle and test token |
| Backend unit | Jest | Pure functions, fake RPC |
| Backend integration | Jest | Real PostgreSQL |
| Website | Playwright | Wallet connect, open and close, position list |
| Website unit | Vitest | Money functions |
| End to end | script | Testnet deployment |

The Playwright test (`frontend/e2e`, `npm run test:e2e`) trades on testnet with a throwaway key in place of Freighter and needs the backend running, so CI does not run it.

## CI

Modelled on `tosbi`'s `.github/workflows/test.yml`: run on push to `main` and on
every pull request. Add the `contracts` job (`cargo test`) when the workspace
exists (step 0.3) and a `backend` job in Phase 4. `tosbi`'s `recalibrate.yml` is
not copied: we have no volatility tables.

## Required cases

| Area | Cases |
| --- | --- |
| Vault | second `set_trading` fails; non-admin refused; withdraw above free funds fails; `pay > reserved_amount` fails |
| Money math | profit, loss, profit cap, rounding direction, fee larger than payout (pure function only; D-5 makes it unreachable through the contract) |
| Trading | collateral below 10 tUSDC refused; stale price refused; unacceptable price refused for long and short, open and close; empty `acceptable_price` takes any price; side cap; vault without free funds |
| Liquidation | exactly at, just below and just above 90% loss, long and short; close and TP/SL refused while liquidatable |
| TP/SL | wrong side of the entry price refused; stop loss at or beyond the liquidation price refused; an empty value clears it |
| Changes | non-admin refused; execute before 5 minutes refused; cancel removes the proposal; each change is applied once; stored data is readable after an upgrade |
| Orders | notional above the cap refused at placement; failed execution (side full included) stays pending; no double execution; cancel returns all money |
| Compatibility | `get_position` fields and types match `mock-perpdex`; readable after close and with a stale price |
| Invariants | random call sequences keep `reserved <= capital`, and `trading` holds at least the collateral of open positions plus the collateral and fee of pending orders |
| Events | every ended position emits one `PositionClosed` with its pnl, payout and reason; a limit execution emits `PositionOpened` before `OrderExecuted` |
| Indexer | replaying events changes nothing; the first run starts at `START_LEDGER`, or at the oldest ledger with a warning; `caught_up_at` moves only when nothing newer is left |
| Keeper | liquidations go first, then TP/SL, then limit orders; only a failing limit order backs off |
| API | a client recovers correct state after an `api` restart; `/health` fails on indexer lag and on a silent keeper; the faucet refuses an address without a trustline or with 1,000 tUSDC or more |

The upgrade tests load the built contracts, so run `stellar contract build` before
`cargo test`.

# Decisions and risks

Everything here is approved. The exact rules are in the other docs; parts marked
**Proposed** there are approved at the plan step that builds them.

## Design choices

| Decision | Why |
| --- | --- |
| Our own small contracts; only `trading` is changeable (code and some settings), behind a timelock (D-21) | Fixes keep the address and open positions; learn governance |
| `trading` holds collateral, `vault` holds its own money | Keeps them apart; practice cross-contract permissions |
| Market orders fill at once at the Reflector price | No price service of our own |
| Funds set aside at open, profit capped at notional | A position can always be paid |
| Limit orders reserve vault funds only on execution | Waiting orders cannot lock the vault |
| Vault keeps the rest after liquidation | Covers price jumps |
| Fees on open and close | Vault income; stale-price abuse pays less |
| Three backend processes | Independent restarts |
| Database notifies `api` | Messages only for committed data |

## Numbered decisions

| Id | Decision | Why |
| --- | --- | --- |
| D-1 | Positions and orders live 30 days (threshold 7), extended on write | Least code; archived entries can be restored |
| D-2 | Cap 100,000 tUSDC per market and side; vault holds 600,000 | All six sides can fill |
| D-3 | `get_position` price has no age check | `tosbi` reads an error as "no position" |
| D-4 | A limit order deposits collateral and fee | Execution cannot fail for lack of money |
| D-5 | Liquidation wins over manual close and TP/SL | Same result whoever sends first |
| D-6 | Minimum collateral 10 tUSDC | Blocks dust and typos |
| D-7 | Keeper reads the database; a GitHub Actions workflow checks `/health` | Least code; the check runs outside Railway |
| D-8 | `PositionOpened` carries all position fields | One event gives the indexer a full row |
| D-9 | PerpDEX uses `tosbi`'s test tUSDC and its asset contract (changed 2026-12-29) | One shared token; `tosbi` keeps its token |
| D-10 | Docker Compose locally, then Railway | Free while developing; the keeper runs with the laptop off |
| D-11 | TP/SL is checked against the entry price | Familiar, no price read; a stop loss cannot move into profit |
| D-12 | An empty TP or SL value clears it | One function, no special values |
| D-13 | `acceptable_price` is optional | Limit orders cover a fixed entry price |
| D-14 | One `PositionClosed` ends every position, liquidation included (changed 2026-12-25) | One event updates the whole row |
| D-15 | A limit order above the cap is refused | It could never execute |
| D-16 | Keeper order: liquidations, TP/SL, limits; only limits back off | Liquidations protect the vault |
| D-17 | Lag is the time since last caught up; first run from `START_LEDGER` | No false alarm on a quiet chain |
| D-18 | Instance storage is extended on every configuration read | Same as `tosbi`; one place per contract |
| D-19 | Own "Get tUSDC" button: trustline, then our faucet | The trader stays on our website |
| D-20 | The faucet in `api` holds `tosbi`'s issuer key | No extra account; testnet money has no value |
| D-22 | The website runs on port 3001 and the api allows that origin only; charts, mark price and PnL on screen come from Binance, orders fill at Reflector (2026-12-31) | A live chart like an exchange; the two prices can differ by a few tenths of a percent |
| D-21 | The `trading` admin changes code, oracle, side cap and admin through a 5-minute timelock | As `tosbi`; a change is visible before it applies |

## Risks accepted (testnet only)

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Price is out of date | A trader who sees the market move elsewhere profits from the vault | 10-minute limit, fees, cap; not eliminated |
| At 20x a 4.5% move allows liquidation; past 5% the loss exceeds collateral | The vault cannot collect the extra loss | Vault keeps liquidation remainders |
| A bug in `trading` | Could drain the vault | `settle` is limited to reserved funds; tests |
| `vault` cannot be changed | A fix means redeploy, with a new `trading` | Tests before deploy |
| A fix to `trading` waits 5 minutes; there is no pause | A bug stays usable during the wait | Tests before deploy |
| The `trading` admin key leaks | New code or a fake oracle can take all collateral and the whole vault after 5 minutes | Proposal event; traders close and the vault admin withdraws free funds; admin may be a multisig account |
| A pending change never expires | A forgotten proposal can be executed at any later time without new notice | Cancel unused proposals |
| An `Upgrade` to code without the change functions | `trading` can never be changed again | Test the new Wasm before proposing it |
| `Change::Admin` with a wrong address | Nobody can change `trading` again | Check the address during the delay, then cancel if wrong |
| `tosbi` quotes for one exchange only | No protection on our positions until `tosbi` changes | Phase 6; test compatibility before deployment (step 2.7) |
| The token belongs to `tosbi` | A new `tosbi` issuer splits the two tokens; ours is fixed in the contracts | Issuer address pinned in `scripts/deploy.sh` |
| The issuer key leaks from `api` | Anyone can mint tUSDC in both projects; needs a new token and contracts | Key lives only in environment variables |
| Database lost | History older than about 7 days (RPC retention) is gone | Back up the database |
| Indexer down | No liquidations or executions for new data | `/health` workflow (D-7) |
| `mark_price` can be old; `Position` has no price time | `tosbi` could sell protection on an old price | None in this interface |

# PerpDEX Technical Design Document

Status: draft for review (2026-12-23). This is the technical source of truth for
the PerpDEX MVP; the structure follows `TOSBI-PROJECT/tosbi-tdd`.

**Proposed** marks what is not approved yet. Everything else is approved; see
the `D-n` [decisions](decisions-and-risks.md).

## Purpose

A backend and database learning project, and the trading venue for
[`tosbi`](https://github.com/TOSBI-PROJECT/tosbi), replacing its `mock-perpdex`.
Testnet only; no real money.

## Scope

- Long and short positions with tUSDC collateral on XLM, BTC and ETH: market and
  limit orders, take profit / stop loss (TP/SL), liquidation.
- A vault, funded by the admin, is the counterparty of every trade.
- Anyone can trigger a limit order, TP/SL or liquidation; our keeper does it.
- `tosbi` can read any position. Where its docs and code differ, follow the code.
- A simple website: connect wallet, get test tUSDC, trade, see positions.
- PerpDEX and `tosbi` use the same tUSDC, issued by `tosbi`; vaults stay separate.
- Prices come from Reflector (one record every 300 s); a price older than 10
  minutes is refused, except by `get_position` (D-3).

**Not in scope:** funding rate (later), order book, spot, vault shares for
investors, borrowing fee, partial close, mainnet.

## Documents

| Doc | Covers |
| --- | --- |
| [architecture.md](architecture.md) | Components, who calls whom, flows |
| [smart-contract.md](smart-contract.md) | `vault`, `trading`, money rules, `tosbi` interface |
| [database.md](database.md) | PostgreSQL schema |
| [api.md](api.md) | REST, WebSocket, faucet |
| [backend.md](backend.md) | Indexer and keeper |
| [testing.md](testing.md) | Test layers, CI, required cases |
| [deployment.md](deployment.md) | Hosting, deploy steps, `tosbi`, secrets |
| [decisions-and-risks.md](decisions-and-risks.md) | Decisions and accepted risks |

## Glossary

| Term | Meaning |
| --- | --- |
| Position | An open bet that a price goes up (long) or down (short) |
| Collateral | What the trader puts in; the most they can lose, apart from fees |
| Leverage | Multiplier: 100 collateral at 10x is a position of notional 1,000 |
| Notional | Position value in tUSDC (`collateral x leverage`) |
| Quantity | Position in asset units; `tosbi` calls this `size` |
| Liquidation | Forced close of a position that lost 90% of its collateral |
| Vault | Pool that pays winners and receives from losers |
| Exposure | Total notional of open positions per asset and side |
| UNIT | `10^7`, the scale of all amounts and prices |

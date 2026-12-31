# Smart contracts

Two contracts; only `trading` is upgradeable (D-21). All amounts and prices are `i128` with 7
decimals. Function names are approved; **parameter lists, types, storage and
errors are Proposed** unless a `D-n` is cited.

## vault

| Function | Caller | Effect | Event (fields) |
| --- | --- | --- | --- |
| `__constructor(admin, token)` | deployer | Sets admin and token | |
| `set_trading(trading)` | admin, once | Names the `trading` contract | `TradingSet` (trading) |
| `deposit(amount)` | admin | Adds funds | `Deposited` (amount) |
| `withdraw(amount)` | admin | Takes out free funds only | `Withdrawn` (amount) |
| `reserve(amount)` | `trading` | Sets funds aside | `Reserved` (amount) |
| `settle(trader, reserved_amount, pay)` | `trading` | Releases the reserve and pays `pay <= reserved_amount` | `Settled` (trader, reserved_amount, pay) |
| `balances() -> (capital, reserved)` | anyone | View | |
| `get_trading() -> Option<Address>` | anyone | View, empty before `set_trading` (approved 2026-12-29) | |

- `reserve` and `settle` (approved 2026-12-24):
  - `reserve(amount: i128)` and
    `settle(trader: Address, reserved_amount: i128, pay: i128)` both return
    `Result<(), Error>`.
  - Both read the stored `Trading` address and call `require_auth` on it;
    `TradingNotSet` before `set_trading`.
  - `reserve`: `amount <= 0` is `InvalidAmount`; `amount > capital - reserved` is
    `InsufficientLiquidity`.
  - `settle`: `reserved_amount <= 0` or `pay < 0` is `InvalidAmount`;
    `pay > reserved_amount` is `PayExceedsReserved`;
    `reserved_amount > reserved` is `ReserveUnderflow`.
  - `pay` is the trader's profit only. `pay = 0` makes no token transfer and
    still emits `Settled`.
  - Event fields are data, not topics.
- Instance storage: `Config` (admin, token), `Trading`, `Reserved`.
- `capital` is the contract's token balance, so fees and losses sent by `trading`
  count without an extra call.
- Invariant: `reserved <= capital`.
- Errors: `AlreadySet`, `TradingNotSet`, `InvalidAmount`,
  `InsufficientLiquidity`, `PayExceedsReserved`, `ReserveUnderflow`.

## trading

The admin can change the code, the oracle, the side cap and the admin address,
always after a 5-minute delay (D-21). The token and the vault are fixed at
deployment.

| Function | Auth |
| --- | --- |
| `__constructor(admin, token, vault, oracle, side_cap)` | deployer |
| `open_position(trader, asset, direction, collateral, leverage, acceptable_price: Option<i128>) -> u64` | `trader` |
| `close_position(position_id, acceptable_price: Option<i128>)` | owner |
| `liquidate(position_id)` | anyone |
| `get_position(position_id) -> Position` | view |
| `limit_order(trader, asset, direction, collateral, leverage, limit_price) -> u64` | `trader` |
| `cancel_limit(order_id)` | owner |
| `execute_limit(order_id) -> u64` | anyone |
| `set_tp_sl(position_id, take_profit: Option<i128>, stop_loss: Option<i128>)` | owner |
| `execute_tp_sl(position_id)` | anyone |
| `migrate_position(position_id)` | anyone |
| `propose(change: Change) -> u64` | admin |
| `execute_propose(id: u64)` | admin, 5 minutes after the proposal |
| `cancel_propose(id: u64)` | admin |

Errors: `CollateralTooSmall`, `InvalidAmount`, `InvalidLeverage`, `UnknownMarket`,
`PriceUnavailable`, `PriceStale`, `PriceNotAcceptable`, `SideCapExceeded`,
`PositionNotFound`, `PositionNotOpen`, `OrderNotPending`, `TriggerNotReached`,
`InvalidTrigger`, `NotLiquidatable`, `PositionLiquidatable`,
`NoPendingChange` (= 17), `Timelocked` (= 18), `InsufficientLiquidity` (= 16, the
vault cannot reserve the notional).

### Changes (D-21)

- Approved 2026-12-28, like the governance in `tosbi`:
  - `enum Change { Upgrade(BytesN<32>), Oracle(Address), SideCap(i128),
    Admin(Address) }`.
  - Fee rate and markets stay in the code. Changing them is an `Upgrade`; the commit
    message says what changed.
  - Each proposal has its own id, starting from 1, so several can be pending.
    Stored as `PendingChange { change, eta }` with `eta = now + 300`; the delay is
    a contract constant.
  - `propose` returns `Result<u64, Error>` and refuses `SideCap <= 0`
    (`InvalidAmount`).
  - `execute_propose` runs when `now >= eta` (else `Timelocked`), removes the proposal and
    applies it. `Upgrade` uses `update_current_contract`.
  - `execute_propose` and `cancel_propose` return `Result<(), Error>`; an unknown id is
    `NoPendingChange`.
  - Events `ChangeProposed` (id, change, eta), `ChangeExecuted` (id) and
    `ChangeCancelled` (id).
- New code must still read the stored data.

### Opening and closing

- `leverage` is a whole number from 1 to 20.
- Collateral is at least 10 tUSDC, a contract constant, for market and limit
  orders (D-6).
- `acceptable_price` is optional; empty means any price. Opening a long and
  closing a short need `price <= acceptable_price`; opening a short and closing a
  long need `price >= acceptable_price` (D-13).
- While a position is liquidatable, `close_position` and `execute_tp_sl` are
  refused: liquidation wins (D-5).
- Approved 2026-12-25:
  - `open_position` takes `leverage: u32` and returns `Result<u64, Error>`;
    `close_position` returns `Result<(), Error>`.
  - Open: the trader sends `collateral` to `trading` and the fee to `vault`, then
    `trading` calls `reserve(notional)`.
  - Close: `pay = max(payout - collateral, 0)`; `trading` calls
    `settle(trader, notional, pay)`, sends the trader `payout - pay` and sends the
    vault the rest of the collateral.
  - `trading` calls `vault` through a `contractclient` trait.
  - Stored position: `PositionRecord { position: Position, collateral, leverage }`.
    The notional is computed, not stored.
  - `NextPosition` starts so that the first id is 1.
  - `liquidate(position_id)` returns `Result<(), Error>` and needs no signature.
    `trading` calls `settle(owner, notional, 0)` and sends the whole collateral to
    the vault. `payout` is 0; `pnl` is the loss at the oracle price, even when it
    is larger than the collateral.

### Limit orders

- `limit_order` takes collateral plus the opening fee and stores both.
  `execute_limit` sends the fee to the vault; `cancel_limit` returns both (D-4).
- A notional above the side cap is refused at placement. The cap is checked
  again on execution; if that side is full, the order stays pending (D-15).
- A long fires when the price is at or below `limit_price`, a short when at or
  above. It opens at the current oracle price.
- Approved 2026-12-25:
  - `limit_order` returns `Result<u64, Error>`, `cancel_limit` returns
    `Result<(), Error>`, `execute_limit` returns `Result<u64, Error>`.
  - `limit_order` reads no price. It refuses collateral below the minimum,
    leverage outside 1 to 20, an unknown market, `limit_price <= 0`
    (`InvalidAmount`) and a notional above the side cap.
  - Stored order: `Order { owner, asset, direction, collateral, leverage,
    limit_price }`. The fee is not stored: `cancel_limit` and `execute_limit`
    compute it again, so an upgrade that changes the rate needs no pending
    orders.
  - Cancelling or executing removes the order; a missing order is
    `OrderNotPending`.
  - `NextOrder` starts so that the first id is 1.

### TP/SL

- Checked against the entry and liquidation prices (D-11, D-5):
  - Long: liquidation price < stop loss < entry price < take profit
  - Short: take profit < entry price < stop loss < liquidation price
- `set_tp_sl` reads no price. A level the market has already passed is accepted
  and executes on the keeper's next run.
- It stores exactly what is sent, so an empty value clears that setting (D-12).
  The website pre-fills both fields.
- Approved 2026-12-26:
  - `set_tp_sl` and `execute_tp_sl` return `Result<(), Error>`.
  - `PositionRecord` gains `take_profit` and `stop_loss`, both `Option<i128>`.
  - `set_tp_sl` returns `InvalidTrigger` for a wrong side or a level `<= 0`. A
    stop loss is wrong when the position would be liquidatable at that price
    (same function and rounding as `liquidate`).
  - Long: take profit fires at `price >= level`, stop loss at `price <= level`;
    reversed for a short.
  - `execute_tp_sl` checks liquidation first (`PositionLiquidatable`), then the
    levels (`TriggerNotReached`, also when none is set). It closes at the current
    oracle price with the closing fee; `reason` is `TakeProfit` or `StopLoss`.
  - Both refuse an unknown id (`PositionNotFound`) and an ended position
    (`PositionNotOpen`).
  - `close_position`, `liquidate` and `execute_tp_sl` end a position through one
    helper.

### Events (D-8, D-14)

| Event | Fields | Emitted on |
| --- | --- | --- |
| `PositionOpened` | position_id, trader, asset, direction, collateral, leverage, notional, quantity, entry_price | market open, limit execution |
| `PositionClosed` | position_id, close_price, close_ts, status, pnl, payout, reason | every ended position, liquidation included |
| `OrderSetted` | order_id, trader, asset, direction, collateral, leverage, limit_price | limit order placed |
| `OrderCancelled` | order_id | limit order cancelled |
| `OrderExecuted` | order_id, position_id | limit order executed |
| `TpSlUpdated` | position_id, take_profit, stop_loss (empty means cleared) | `set_tp_sl` |

- On liquidation, `pnl` is the loss at the price used to liquidate (for example
  -95 on 100 collateral), not the whole collateral.
- `reason` is `Manual = 0, TakeProfit = 1, StopLoss = 2, Liquidation = 3`.
- One event ends a position (approved 2026-12-25, D-14). `tosbi` reads no
  events, only `get_position`, so the `mock-perpdex` event layout is not kept.

### Storage

| Key | Kind | Value |
| --- | --- | --- |
| `Config` | instance | admin, token, vault, oracle, side cap |
| `NextChange` | instance | counter |
| `Change(u64)` | persistent | pending change and the time it can run |
| `NextPosition`, `NextOrder` | instance | counters |
| `Exposure(asset, direction)` | instance | total open notional |
| `Position(id)` | persistent | position, kept after close |
| `Order(u64)` | persistent | limit order |

- The position id is a `u64` counter, separate from the order id counter. It was the last 8 bytes
  of a `BytesN<32>` before; `migrate_position(position_id)` moves a position stored under that key.
  Clients keep ids as strings or `BigInt`, never `Number`.
- Persistent entries are extended to 30 days (threshold 7 days) only when written
  (D-1). There is no extend function; an archived entry is restored when needed
  (check the restore behaviour in step 2.1).
- Instance storage and code, in both contracts: call
  `env.storage().instance().extend_ttl` (30 days, threshold 7) in the one helper
  that reads the configuration, as `tosbi` does. A contract unused for that long
  is archived and has to be restored (D-18).

## Position interface for `tosbi`

```rust
pub enum Direction { Long = 0, Short = 1 }
pub enum PositionStatus { Opened = 0, Closed = 1, Liquidated = 2 }

pub struct Position {
    pub owner: Address,
    pub asset: Symbol,              // "XLM", "BTC", "ETH"
    pub direction: Direction,
    pub size: i128,                 // asset units (our "quantity")
    pub entry_price: i128,
    pub mark_price: i128,           // live while Opened
    pub status: PositionStatus,
    pub open_ts: u64,
    pub close_price: Option<i128>,  // set when Closed or Liquidated
    pub close_ts: Option<u64>,
}
```

This is what `get_position` returns; the stored record also holds collateral,
leverage, take profit and stop loss (the last two from step 2.6).

Rules from the `tosbi` TDD:

- Field names and enum numbers must match exactly; enum variant names are not
  stored on chain.
- `close_price` and `close_ts` are written in the same transaction that ends the
  position.
- `tosbi` reads with `try_get_position`, where an error means "no position". So
  `get_position` must not fail for an existing id when the price is stale:
  `mark_price` is the last Reflector price without the age check, and closed
  positions do not read the oracle (D-3).
- `tosbi` accepts `close_price` only within 1.5% of the oracle price at
  `close_ts`, otherwise it uses the oracle price.

## Money rules

- `notional = collateral x leverage`
- `quantity = notional x UNIT / entry_price`
- `pnl = notional x (price - entry_price) / entry_price`, reversed for a short
- Profit is at most `notional`.
- Fee: 0.1% of notional on open (paid on top of collateral) and 0.1% on close (taken
  from the payout, never more than the payout; a guard only, unreachable since
  D-5).
- `payout = max(collateral + pnl, 0) - closing fee`
- Liquidatable when `loss x 10 >= collateral x 9`. The vault keeps the rest; no
  closing fee.
  - Long: `price <= entry x (1 - 0.9 / leverage)`
  - Short: `price >= entry x (1 + 0.9 / leverage)`
- Integers only; rounding favors the vault (profit down, loss and fee up).

Example: long XLM, 100 collateral, 10x, entry 0.40: notional 1,000, quantity 2,500
XLM. At 0.44 the profit is 100. At 0.364 it is liquidatable.

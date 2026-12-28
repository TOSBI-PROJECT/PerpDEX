#![no_std]
use crate::price::{last_price, price, MARKETS};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, token,
    Address, BytesN, ContractExecutable, Env, Symbol,
};

mod price;

const UNIT: i128 = 10_000_000;
const MIN_COLLATERAL: i128 = 10 * UNIT;
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;
const CHANGE_DELAY: u64 = 300;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub token: Address,
    pub vault: Address,
    pub oracle: Address,
    pub side_cap: i128,
}

#[contracttype]
pub enum Key {
    Config,
    NextPosition,
    Position(BytesN<32>),
    Exposure(Symbol, Direction),
    NextOrder,
    Order(u64),
    NextChange,
    Change(u64),
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Direction {
    Long = 0,
    Short = 1,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PositionStatus {
    Opened = 0,
    Closed = 1,
    Liquidated = 2,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum CloseReason {
    Manual = 0,
    TakeProfit = 1,
    StopLoss = 2,
    Liquidation = 3,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Position {
    pub owner: Address,
    pub asset: Symbol,
    pub direction: Direction,
    pub size: i128,
    pub entry_price: i128,
    pub mark_price: i128,
    pub status: PositionStatus,
    pub open_ts: u64,
    pub close_price: Option<i128>,
    pub close_ts: Option<u64>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PositionRecord {
    pub position: Position,
    pub collateral: i128,
    pub leverage: u32,
    pub take_profit: Option<i128>,
    pub stop_loss: Option<i128>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub owner: Address,
    pub asset: Symbol,
    pub direction: Direction,
    pub collateral: i128,
    pub leverage: u32,
    pub open_fee: i128,
    pub limit_price: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Change {
    Upgrade(BytesN<32>),
    Oracle(Address),
    SideCap(i128),
    Admin(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingChange {
    pub change: Change,
    pub eta: u64,
}

#[contractevent]
pub struct ChangeProposed {
    #[topic]
    pub id: u64,
    pub change: Change,
    pub eta: u64,
}

#[contractevent]
pub struct ChangeExecuted {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct ChangeCancelled {
    #[topic]
    pub id: u64,
}

#[contractevent]
pub struct PositionOpened {
    pub position_id: BytesN<32>,
    pub trader: Address,
    pub asset: Symbol,
    pub direction: Direction,
    pub collateral: i128,
    pub leverage: u32,
    pub notional: i128,
    pub quantity: i128,
    pub entry_price: i128,
}

#[contractevent]
pub struct PositionClosed {
    #[topic]
    pub position_id: BytesN<32>,
    pub status: PositionStatus,
    pub pnl: i128,
    pub payout: i128,
    pub reason: CloseReason,
    pub close_price: i128,
    pub close_ts: u64,
}

#[contractevent]
pub struct OrderSetted {
    pub order_id: u64,
    pub trader: Address,
    pub asset: Symbol,
    pub direction: Direction,
    pub collateral: i128,
    pub leverage: u32,
    pub open_fee: i128,
    pub limit_price: i128,
}

#[contractevent]
pub struct OrderCancelled {
    pub order_id: u64,
}

#[contractevent]
pub struct OrderExecuted {
    pub order_id: u64,
    pub position_id: BytesN<32>,
}

#[contractevent]
pub struct TpSlUpdated {
    pub position_id: BytesN<32>,
    pub take_profit: Option<i128>,
    pub stop_loss: Option<i128>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    CollateralTooSmall = 1,
    InvalidAmount = 2,
    InvalidLeverage = 3,
    UnknownMarket = 4,
    PriceUnavailable = 5,
    PriceStale = 6,
    PriceNotAcceptable = 7,
    SideCapExceeded = 8,
    PositionNotFound = 9,
    PositionNotOpen = 10,
    OrderNotPending = 11,
    TriggerNotReached = 12,
    InvalidTrigger = 13,
    NotLiquidatable = 14,
    PositionLiquidatable = 15,
    InsufficientLiquidity = 16,
    NoPendingChange = 17,
    Timelocked = 18,
}

#[contractclient(name = "VaultClient")]
pub trait Vault {
    fn reserve(env: Env, amount: i128);
    fn settle(env: Env, trader: Address, reserved_amount: i128, pay: i128);
}

#[contract]
pub struct Trading;

#[contractimpl]
impl Trading {
    pub fn __constructor(
        env: Env,
        admin: Address,
        token: Address,
        vault: Address,
        oracle: Address,
        side_cap: i128,
    ) {
        assert!(side_cap > 0, "side_cap must be positive");
        let config = Config {
            admin,
            token,
            vault,
            oracle,
            side_cap,
        };
        env.storage().instance().set(&Key::Config, &config);
    }
    pub fn open_position(
        env: Env,
        trader: Address,
        asset: Symbol,
        direction: Direction,
        collateral: i128,
        leverage: u32,
        acceptable_price: Option<i128>,
    ) -> Result<BytesN<32>, Error> {
        if collateral < MIN_COLLATERAL {
            return Err(Error::CollateralTooSmall);
        }
        if !(1..=20).contains(&leverage) {
            return Err(Error::InvalidLeverage);
        }
        trader.require_auth();
        let config = config(&env);
        let price = price(&env, &config.oracle, &asset)?;
        check_price(price, acceptable_price, direction == Direction::Long)?;
        let notional = notional(collateral, leverage);
        token(&env, &config).transfer(&trader, &env.current_contract_address(), &collateral);
        token(&env, &config).transfer(&trader, &config.vault, &fee(notional));
        start_position(
            &env, &config, trader, asset, direction, collateral, leverage, price,
        )
    }
    pub fn close_position(
        env: Env,
        position_id: BytesN<32>,
        acceptable_price: Option<i128>,
    ) -> Result<(), Error> {
        let record: PositionRecord = env
            .storage()
            .persistent()
            .get(&Key::Position(position_id.clone()))
            .ok_or(Error::PositionNotFound)?;
        record.position.owner.require_auth();
        if record.position.status != PositionStatus::Opened {
            return Err(Error::PositionNotOpen);
        }
        let config = config(&env);
        let price = price(&env, &config.oracle, &record.position.asset)?;
        check_price(
            price,
            acceptable_price,
            record.position.direction == Direction::Short,
        )?;
        let notional = notional(record.collateral, record.leverage);
        let fee = fee(notional);
        let pnl = pnl(
            record.position.direction,
            notional,
            record.position.entry_price,
            price,
        );
        if is_liquidatable(record.collateral, pnl) {
            return Err(Error::PositionLiquidatable);
        }
        let payout = payout(record.collateral, pnl, fee);
        end_position(
            &env,
            &config,
            position_id,
            record,
            price,
            pnl,
            payout,
            CloseReason::Manual,
        );
        Ok(())
    }
    pub fn liquidate(env: Env, position_id: BytesN<32>) -> Result<(), Error> {
        let record: PositionRecord = env
            .storage()
            .persistent()
            .get(&Key::Position(position_id.clone()))
            .ok_or(Error::PositionNotFound)?;
        if record.position.status != PositionStatus::Opened {
            return Err(Error::PositionNotOpen);
        }
        let config = config(&env);
        let price = price(&env, &config.oracle, &record.position.asset)?;
        let notional = notional(record.collateral, record.leverage);
        let pnl = pnl(
            record.position.direction,
            notional,
            record.position.entry_price,
            price,
        );
        if !is_liquidatable(record.collateral, pnl) {
            return Err(Error::NotLiquidatable);
        }
        end_position(
            &env,
            &config,
            position_id,
            record,
            price,
            pnl,
            0,
            CloseReason::Liquidation,
        );
        Ok(())
    }
    pub fn limit_order(
        env: Env,
        trader: Address,
        asset: Symbol,
        direction: Direction,
        collateral: i128,
        leverage: u32,
        limit_price: i128,
    ) -> Result<u64, Error> {
        trader.require_auth();
        if collateral < MIN_COLLATERAL {
            return Err(Error::CollateralTooSmall);
        }
        if !(1..=20).contains(&leverage) {
            return Err(Error::InvalidLeverage);
        }
        if !MARKETS.contains(&asset) {
            return Err(Error::UnknownMarket);
        }
        if limit_price <= 0 {
            return Err(Error::InvalidAmount);
        }
        let config = config(&env);
        let notional = notional(collateral, leverage);
        if notional > config.side_cap {
            return Err(Error::SideCapExceeded);
        }
        let open_fee = fee(notional);
        token(&env, &config).transfer(
            &trader,
            &env.current_contract_address(),
            &(collateral + open_fee),
        );
        let order_id = env.storage().instance().get(&Key::NextOrder).unwrap_or(0) + 1;
        env.storage().instance().set(&Key::NextOrder, &order_id);
        let order = Order {
            owner: trader.clone(),
            asset: asset.clone(),
            direction,
            collateral,
            leverage,
            open_fee,
            limit_price,
        };
        env.storage()
            .persistent()
            .set(&Key::Order(order_id), &order);
        env.storage()
            .persistent()
            .extend_ttl(&Key::Order(order_id), TTL_THRESHOLD, TTL_EXTEND_TO);
        OrderSetted {
            order_id,
            trader,
            asset,
            direction,
            collateral,
            leverage,
            open_fee,
            limit_price,
        }
        .publish(&env);
        Ok(order_id)
    }
    pub fn cancel_limit(env: Env, order_id: u64) -> Result<(), Error> {
        let order: Order = env
            .storage()
            .persistent()
            .get(&Key::Order(order_id))
            .ok_or(Error::OrderNotPending)?;
        order.owner.require_auth();
        env.storage().persistent().remove(&Key::Order(order_id));
        let config = config(&env);
        token(&env, &config).transfer(
            &env.current_contract_address(),
            &order.owner,
            &(order.collateral + order.open_fee),
        );
        OrderCancelled { order_id }.publish(&env);
        Ok(())
    }
    pub fn execute_limit(env: Env, order_id: u64) -> Result<BytesN<32>, Error> {
        let order: Order = env
            .storage()
            .persistent()
            .get(&Key::Order(order_id))
            .ok_or(Error::OrderNotPending)?;
        let config = config(&env);
        let price = price(&env, &config.oracle, &order.asset)?;
        check_price(
            price,
            Some(order.limit_price),
            order.direction == Direction::Long,
        )
        .map_err(|_| Error::TriggerNotReached)?;
        env.storage().persistent().remove(&Key::Order(order_id));
        token(&env, &config).transfer(
            &env.current_contract_address(),
            &config.vault,
            &order.open_fee,
        );
        let position_id = start_position(
            &env,
            &config,
            order.owner,
            order.asset,
            order.direction,
            order.collateral,
            order.leverage,
            price,
        )?;
        OrderExecuted {
            order_id,
            position_id: position_id.clone(),
        }
        .publish(&env);
        Ok(position_id)
    }
    pub fn set_tp_sl(
        env: Env,
        position_id: BytesN<32>,
        take_profit: Option<i128>,
        stop_loss: Option<i128>,
    ) -> Result<(), Error> {
        let mut record: PositionRecord = env
            .storage()
            .persistent()
            .get(&Key::Position(position_id.clone()))
            .ok_or(Error::PositionNotFound)?;
        record.position.owner.require_auth();
        if record.position.status != PositionStatus::Opened {
            return Err(Error::PositionNotOpen);
        }
        if let Some(tp) = take_profit {
            let entry_price = record.position.entry_price;
            let wrong_side = match record.position.direction {
                Direction::Long => tp <= entry_price,
                Direction::Short => tp >= entry_price,
            };
            if tp <= 0 || wrong_side {
                return Err(Error::InvalidTrigger);
            }
        }
        if let Some(sl) = stop_loss {
            let entry_price = record.position.entry_price;
            let wrong_side = match record.position.direction {
                Direction::Long => sl >= entry_price,
                Direction::Short => sl <= entry_price,
            };
            // Liquidation is always below 2x entry, so this also keeps `pnl` from overflowing.
            if sl <= 0 || wrong_side || sl >= 2 * entry_price {
                return Err(Error::InvalidTrigger);
            }
            let notional = notional(record.collateral, record.leverage);
            let pnl = pnl(record.position.direction, notional, entry_price, sl);
            if is_liquidatable(record.collateral, pnl) {
                return Err(Error::InvalidTrigger);
            }
        }
        record.take_profit = take_profit;
        record.stop_loss = stop_loss;
        save_position(&env, &position_id, &record);
        TpSlUpdated {
            position_id,
            take_profit,
            stop_loss,
        }
        .publish(&env);
        Ok(())
    }
    pub fn execute_tp_sl(env: Env, position_id: BytesN<32>) -> Result<(), Error> {
        let mut record: PositionRecord = env
            .storage()
            .persistent()
            .get(&Key::Position(position_id.clone()))
            .ok_or(Error::PositionNotFound)?;
        if record.position.status != PositionStatus::Opened {
            return Err(Error::PositionNotOpen);
        }
        let config = config(&env);
        let price = price(&env, &config.oracle, &record.position.asset)?;
        let notional = notional(record.collateral, record.leverage);
        let pnl = pnl(
            record.position.direction,
            notional,
            record.position.entry_price,
            price,
        );
        if is_liquidatable(record.collateral, pnl) {
            return Err(Error::PositionLiquidatable);
        }
        let long = record.position.direction == Direction::Long;
        let tp_hit = record
            .take_profit
            .is_some_and(|tp| if long { price >= tp } else { price <= tp });
        let sl_hit = record
            .stop_loss
            .is_some_and(|sl| if long { price <= sl } else { price >= sl });
        let reason = if tp_hit {
            CloseReason::TakeProfit
        } else if sl_hit {
            CloseReason::StopLoss
        } else {
            return Err(Error::TriggerNotReached);
        };
        let payout = payout(record.collateral, pnl, fee(notional));
        end_position(
            &env,
            &config,
            position_id,
            record,
            price,
            pnl,
            payout,
            reason,
        );
        Ok(())
    }
    pub fn get_position(env: Env, position_id: BytesN<32>) -> Result<Position, Error> {
        let record: PositionRecord = env
            .storage()
            .persistent()
            .get(&Key::Position(position_id))
            .ok_or(Error::PositionNotFound)?;
        let mut position: Position = record.position;
        if position.status == PositionStatus::Opened {
            let config = config(&env);
            let (price, _) = last_price(&env, &config.oracle, &position.asset)?;
            position.mark_price = price;
        }
        Ok(position)
    }
    pub fn propose(env: Env, change: Change) -> Result<u64, Error> {
        config(&env).admin.require_auth();
        if let Change::SideCap(cap) = change {
            if cap <= 0 {
                return Err(Error::InvalidAmount);
            }
        }
        let id = env.storage().instance().get(&Key::NextChange).unwrap_or(0) + 1;
        env.storage().instance().set(&Key::NextChange, &id);
        let eta = env.ledger().timestamp() + CHANGE_DELAY;
        let pending = PendingChange {
            change: change.clone(),
            eta,
        };
        env.storage().persistent().set(&Key::Change(id), &pending);
        env.storage()
            .persistent()
            .extend_ttl(&Key::Change(id), TTL_THRESHOLD, TTL_EXTEND_TO);
        ChangeProposed { id, change, eta }.publish(&env);
        Ok(id)
    }
    pub fn execute_propose(env: Env, id: u64) -> Result<(), Error> {
        let mut config = config(&env);
        config.admin.require_auth();
        let pending: PendingChange = env
            .storage()
            .persistent()
            .get(&Key::Change(id))
            .ok_or(Error::NoPendingChange)?;
        if pending.eta > env.ledger().timestamp() {
            return Err(Error::Timelocked);
        }
        env.storage().persistent().remove(&Key::Change(id.clone()));
        match pending.change {
            Change::Admin(admin) => config.admin = admin,
            Change::Oracle(oracle) => config.oracle = oracle,
            Change::SideCap(side_cap) => config.side_cap = side_cap,
            Change::Upgrade(hash) => env
                .deployer()
                .update_current_contract(ContractExecutable::Wasm(hash)),
        }
        env.storage().instance().set(&Key::Config, &config);
        ChangeExecuted { id }.publish(&env);
        Ok(())
    }
    pub fn cancel_propose(env: Env, id: u64) -> Result<(), Error> {
        config(&env).admin.require_auth();
        let pending: PendingChange = env
            .storage()
            .persistent()
            .get(&Key::Change(id))
            .ok_or(Error::NoPendingChange)?;
        env.storage().persistent().remove(&Key::Change(id));
        ChangeCancelled { id }.publish(&env);
        Ok(())
    }
}

fn notional(collateral: i128, leverage: u32) -> i128 {
    collateral * leverage as i128
}

fn quantity(notional: i128, entry_price: i128) -> i128 {
    notional * UNIT / entry_price
}

fn fee(notional: i128) -> i128 {
    (notional + 999) / 1_000
}

fn pnl(direction: Direction, notional: i128, entry_price: i128, price: i128) -> i128 {
    let diff = match direction {
        Direction::Long => price - entry_price,
        Direction::Short => entry_price - price,
    };
    (notional * diff).div_euclid(entry_price).min(notional)
}

fn payout(collateral: i128, pnl: i128, fee: i128) -> i128 {
    (collateral + pnl - fee).max(0)
}

fn is_liquidatable(collateral: i128, pnl: i128) -> bool {
    -pnl * 10 >= collateral * 9
}

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage().instance().get(&Key::Config).unwrap()
}

fn token<'a>(env: &Env, config: &Config) -> token::TokenClient<'a> {
    token::TokenClient::new(env, &config.token)
}

fn check_price(price: i128, limit: Option<i128>, is_buy: bool) -> Result<(), Error> {
    let Some(limit) = limit else {
        return Ok(());
    };
    if is_buy && price > limit {
        return Err(Error::PriceNotAcceptable);
    }
    if !is_buy && price < limit {
        return Err(Error::PriceNotAcceptable);
    }
    Ok(())
}

fn update_exposure(env: &Env, asset: &Symbol, direction: Direction, amount: i128) -> i128 {
    let key = Key::Exposure(asset.clone(), direction);
    let current = env.storage().instance().get(&key).unwrap_or(0);
    env.storage().instance().set(&key, &(current + amount));
    current + amount
}
fn save_position(env: &Env, id: &BytesN<32>, record: &PositionRecord) {
    let key = Key::Position(id.clone());
    env.storage().persistent().set(&key, record);
    env.storage()
        .persistent()
        .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn next_position_id(env: &Env) -> BytesN<32> {
    let next: u64 = env
        .storage()
        .instance()
        .get(&Key::NextPosition)
        .unwrap_or(0)
        + 1;
    env.storage().instance().set(&Key::NextPosition, &next);
    let mut bytes = [0; 32];
    bytes[24..].copy_from_slice(&next.to_be_bytes());
    BytesN::from_array(env, &bytes)
}

fn start_position(
    env: &Env,
    config: &Config,
    trader: Address,
    asset: Symbol,
    direction: Direction,
    collateral: i128,
    leverage: u32,
    price: i128,
) -> Result<BytesN<32>, Error> {
    let notional = notional(collateral, leverage);
    if update_exposure(env, &asset, direction, notional) > config.side_cap {
        return Err(Error::SideCapExceeded);
    }
    if VaultClient::new(env, &config.vault)
        .try_reserve(&notional)
        .is_err()
    {
        return Err(Error::InsufficientLiquidity);
    };
    let record = PositionRecord {
        position: Position {
            owner: trader.clone(),
            asset: asset.clone(),
            direction,
            size: quantity(notional, price),
            entry_price: price,
            mark_price: price,
            status: PositionStatus::Opened,
            open_ts: env.ledger().timestamp(),
            close_price: None,
            close_ts: None,
        },
        collateral,
        leverage,
        take_profit: None,
        stop_loss: None,
    };
    let id = next_position_id(env);
    save_position(env, &id, &record);
    PositionOpened {
        position_id: id.clone(),
        trader,
        asset,
        direction,
        collateral,
        leverage,
        notional,
        quantity: quantity(notional, price),
        entry_price: price,
    }
    .publish(env);
    Ok(id)
}
fn end_position(
    env: &Env,
    config: &Config,
    position_id: BytesN<32>,
    mut record: PositionRecord,
    price: i128,
    pnl: i128,
    payout: i128,
    reason: CloseReason,
) {
    let notional = notional(record.collateral, record.leverage);
    let pay = (payout - record.collateral).max(0);
    VaultClient::new(env, &config.vault).settle(&record.position.owner, &notional, &pay);
    if payout > pay {
        token(env, config).transfer(
            &env.current_contract_address(),
            &record.position.owner,
            &(payout - pay),
        );
    }
    token(env, config).transfer(
        &env.current_contract_address(),
        &config.vault,
        &(record.collateral - payout + pay),
    );
    update_exposure(
        env,
        &record.position.asset,
        record.position.direction,
        -notional,
    );
    record.position.status = match reason {
        CloseReason::Liquidation => PositionStatus::Liquidated,
        _ => PositionStatus::Closed,
    };
    record.position.close_price = Some(price);
    record.position.close_ts = Some(env.ledger().timestamp());
    save_position(env, &position_id, &record);
    PositionClosed {
        position_id,
        status: record.position.status,
        pnl,
        payout,
        reason,
        close_price: price,
        close_ts: env.ledger().timestamp(),
    }
    .publish(env);
}

#[cfg(test)]
mod test;

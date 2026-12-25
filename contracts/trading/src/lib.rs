#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol};

mod price;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub admin: Address,
    pub token: Address,
    pub vault: Address,
    pub oracle: Address,
    pub oi_cap: i128,
}

#[contracttype]
pub enum Key {
    Config,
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
    OpenInterestExceeded = 8,
    PositionNotFound = 9,
    PositionNotOpen = 10,
    OrderNotPending = 11,
    TriggerNotReached = 12,
    InvalidTrigger = 13,
    NotLiquidatable = 14,
    PositionLiquidatable = 15,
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
        oi_cap: i128,
    ) {
        assert!(oi_cap > 0, "oi_cap must be positive");
        let config = Config {
            admin,
            token,
            vault,
            oracle,
            oi_cap,
        };
        env.storage().instance().set(&Key::Config, &config);
    }
}

#[cfg(test)]
mod test;

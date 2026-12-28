#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
};

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracttype]
pub enum Key {
    Config,
    Trading,
    Reserved,
}

#[contracttype]
pub struct Config {
    pub admin: Address,
    pub token: Address,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadySet = 1,
    InvalidAmount = 2,
    InsufficientLiquidity = 3,
    TradingNotSet = 4,
    PayExceedsReserved = 5,
    ReserveUnderflow = 6,
}

#[contractevent]
pub struct TradingSet {
    pub trading: Address,
}

#[contractevent]
pub struct Deposited {
    amount: i128,
}

#[contractevent]
pub struct Withdrawn {
    amount: i128,
}

#[contractevent]
pub struct Reserved {
    amount: i128,
}

#[contractevent]
pub struct Settled {
    trader: Address,
    reserved_amount: i128,
    pay: i128,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, token: Address) {
        let config = Config { admin, token };
        env.storage().instance().set(&Key::Config, &config);
    }
    pub fn set_trading(env: Env, trading: Address) -> Result<(), Error> {
        let config = config(&env);
        config.admin.require_auth();
        if env.storage().instance().has(&Key::Trading) {
            return Err(Error::AlreadySet);
        }
        env.storage().instance().set(&Key::Trading, &trading);
        TradingSet { trading }.publish(&env);
        Ok(())
    }
    pub fn get_trading(env: Env) -> Option<Address> {
        env.storage().instance().get(&Key::Trading)
    }
    pub fn balances(env: Env) -> (i128, i128) {
        let config = config(&env);
        let capital: i128 =
            token::TokenClient::new(&env, &config.token).balance(&env.current_contract_address());
        let reserved: i128 = env.storage().instance().get(&Key::Reserved).unwrap_or(0);
        (capital, reserved)
    }
    pub fn deposit(env: Env, amount: i128) -> Result<(), Error> {
        let config = config(&env);
        config.admin.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        token::TokenClient::new(&env, &config.token).transfer(
            &config.admin,
            &env.current_contract_address(),
            &amount,
        );
        Deposited { amount }.publish(&env);
        Ok(())
    }
    pub fn withdraw(env: Env, amount: i128) -> Result<(), Error> {
        let config = config(&env);
        config.admin.require_auth();
        let (capital, reserved) = Self::balances(env.clone());
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > capital - reserved {
            return Err(Error::InsufficientLiquidity);
        }
        token::TokenClient::new(&env, &config.token).transfer(
            &env.current_contract_address(),
            &config.admin,
            &amount,
        );
        Withdrawn { amount }.publish(&env);
        Ok(())
    }
    pub fn reserve(env: Env, amount: i128) -> Result<(), Error> {
        trading(&env)?.require_auth();
        let (capital, reserved) = Self::balances(env.clone());
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if amount > capital - reserved {
            return Err(Error::InsufficientLiquidity);
        }
        env.storage()
            .instance()
            .set(&Key::Reserved, &(reserved + amount));
        Reserved { amount }.publish(&env);
        Ok(())
    }
    pub fn settle(
        env: Env,
        trader: Address,
        reserved_amount: i128,
        pay: i128,
    ) -> Result<(), Error> {
        trading(&env)?.require_auth();
        let config = config(&env);
        let (_, reserved) = Self::balances(env.clone());
        if reserved_amount <= 0 || pay < 0 {
            return Err(Error::InvalidAmount);
        }
        if pay > reserved_amount {
            return Err(Error::PayExceedsReserved);
        }
        if reserved_amount > reserved {
            return Err(Error::ReserveUnderflow);
        }
        env.storage()
            .instance()
            .set(&Key::Reserved, &(reserved - reserved_amount));
        if pay > 0 {
            token::TokenClient::new(&env, &config.token).transfer(
                &env.current_contract_address(),
                &trader,
                &pay,
            );
        }
        Settled {
            trader,
            reserved_amount,
            pay,
        }
        .publish(&env);
        Ok(())
    }
}

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.storage().instance().get(&Key::Config).unwrap()
}

fn trading(env: &Env) -> Result<Address, Error> {
    env.storage()
        .instance()
        .get(&Key::Trading)
        .ok_or(Error::TradingNotSet)
}

#[cfg(test)]
mod test;

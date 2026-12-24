#![no_std]
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env,
};

#[contracttype]
pub enum Key {
    Admin,
    Token,
    Trading,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadySet = 1,
}

#[contractevent]
pub struct TradingSet {
    pub trading: Address,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, token: Address) {
        env.storage().instance().set(&Key::Admin, &admin);
        env.storage().instance().set(&Key::Token, &token);
    }
    pub fn set_trading(env: Env, trading: Address) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        if env.storage().instance().has(&Key::Trading) {
            return Err(Error::AlreadySet);
        }
        env.storage().instance().set(&Key::Trading, &trading);
        TradingSet { trading }.publish(&env);
        Ok(())
    }
}

#[cfg(test)]
mod test;

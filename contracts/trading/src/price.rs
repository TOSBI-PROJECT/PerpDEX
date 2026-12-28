use soroban_sdk::{contractclient, contracttype, symbol_short, Address, Env, Symbol};

use crate::Error;

const MAX_AGE_SECS: u64 = 600;
pub const MARKETS: [Symbol; 3] = [
    symbol_short!("XLM"),
    symbol_short!("BTC"),
    symbol_short!("ETH"),
];

#[contracttype]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}
pub fn last_price(env: &Env, oracle: &Address, asset: &Symbol) -> Result<(i128, u64), Error> {
    if !MARKETS.contains(asset) {
        return Err(Error::UnknownMarket);
    }
    let client = OracleClient::new(env, oracle);
    let data = client
        .lastprice(&Asset::Other(asset.clone()))
        .ok_or(Error::PriceUnavailable)?;
    let price = data.price / 10_i128.pow(client.decimals() - 7);
    if price <= 0 {
        return Err(Error::PriceUnavailable);
    }
    Ok((price, data.timestamp))
}
pub fn price(env: &Env, oracle: &Address, asset: &Symbol) -> Result<i128, Error> {
    let (price, timestamp) = last_price(env, oracle, asset)?;
    let age = env.ledger().timestamp().abs_diff(timestamp);
    if age > MAX_AGE_SECS {
        return Err(Error::PriceStale);
    }
    Ok(price)
}

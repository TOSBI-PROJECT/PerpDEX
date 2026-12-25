use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _},
    Address, Env, Symbol,
};

use crate::{price::price, Config, Direction, Error, Key, PositionStatus, Trading};

const NOW: u64 = 1_000_000;

// Reflector stand-in: 14 decimals, one record per asset. The SEP-40 types are declared again
// on purpose, so a wrong definition in `price.rs` fails the tests instead of passing on both sides.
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

#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, asset: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&asset, &PriceData { price, timestamp });
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Other(symbol) = asset else {
            return None;
        };
        env.storage().instance().get(&symbol)
    }
}

/// An oracle whose XLM record was written `age` seconds before now.
fn xlm_oracle(env: &Env, age: u64) -> Address {
    env.ledger().set_timestamp(NOW);
    let oracle = env.register(MockOracle, ());
    MockOracleClient::new(env, &oracle).set(
        &symbol_short!("XLM"),
        &39_876_543_210_987,
        &(NOW - age),
    );
    oracle
}

#[test]
fn price_is_rescaled_to_7_decimals() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);

    assert_eq!(price(&env, &oracle, &symbol_short!("XLM")), Ok(3_987_654));
}

#[test]
fn price_exactly_10_minutes_old_is_accepted() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 600);

    assert_eq!(price(&env, &oracle, &symbol_short!("XLM")), Ok(3_987_654));
}

#[test]
fn price_older_than_10_minutes_is_rejected() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 601);

    assert_eq!(
        price(&env, &oracle, &symbol_short!("XLM")),
        Err(Error::PriceStale)
    );
}

#[test]
fn price_timestamped_in_milliseconds_is_rejected() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);
    let xlm = symbol_short!("XLM");
    MockOracleClient::new(&env, &oracle).set(&xlm, &39_876_543_210_987, &(NOW * 1_000));

    assert_eq!(price(&env, &oracle, &xlm), Err(Error::PriceStale));
}

#[test]
fn btc_and_eth_are_markets() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);
    for asset in [symbol_short!("BTC"), symbol_short!("ETH")] {
        MockOracleClient::new(&env, &oracle).set(&asset, &39_876_543_210_987, &NOW);

        assert_eq!(price(&env, &oracle, &asset), Ok(3_987_654));
    }
}

// The oracle prices DOGE, but we do not trade it.
#[test]
fn unlisted_asset_is_rejected() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);
    let doge = symbol_short!("DOGE");
    MockOracleClient::new(&env, &oracle).set(&doge, &39_876_543_210_987, &NOW);

    assert_eq!(price(&env, &oracle, &doge), Err(Error::UnknownMarket));
}

#[test]
fn missing_price_is_unavailable() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);

    assert_eq!(
        price(&env, &oracle, &symbol_short!("BTC")),
        Err(Error::PriceUnavailable)
    );
}

// Below 10^7 (with 14 decimals) a price rounds down to 0 after rescaling.
#[test]
fn price_that_is_not_positive_is_unavailable() {
    let env = Env::default();
    let oracle = xlm_oracle(&env, 0);
    let xlm = symbol_short!("XLM");
    for bad in [-39_876_543_210_987, 0, 9_999_999] {
        MockOracleClient::new(&env, &oracle).set(&xlm, &bad, &NOW);

        assert_eq!(price(&env, &oracle, &xlm), Err(Error::PriceUnavailable));
    }
}

#[test]
fn constructor_stores_config() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let token = Address::generate(&env);
    let vault = Address::generate(&env);
    let oracle = Address::generate(&env);
    let oi_cap: i128 = 100_000 * 10_000_000;

    let id = env.register(
        Trading,
        (
            admin.clone(),
            token.clone(),
            vault.clone(),
            oracle.clone(),
            oi_cap,
        ),
    );

    let stored: Option<Config> =
        env.as_contract(&id, || env.storage().instance().get(&Key::Config));
    assert_eq!(
        stored,
        Some(Config {
            admin,
            token,
            vault,
            oracle,
            oi_cap
        })
    );
}

#[test]
#[should_panic(expected = "oi_cap must be positive")]
fn constructor_rejects_zero_oi_cap() {
    let env = Env::default();
    let any = Address::generate(&env);

    env.register(
        Trading,
        (any.clone(), any.clone(), any.clone(), any.clone(), 0_i128),
    );
}

// `tosbi` decodes these numbers, so they may never change.
#[test]
fn enum_numbers_match_tosbi() {
    assert_eq!(Direction::Long as u32, 0);
    assert_eq!(Direction::Short as u32, 1);
    assert_eq!(PositionStatus::Opened as u32, 0);
    assert_eq!(PositionStatus::Closed as u32, 1);
    assert_eq!(PositionStatus::Liquidated as u32, 2);
}

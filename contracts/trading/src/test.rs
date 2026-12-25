use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, Ledger as _},
    Address, Env, Symbol,
};

use crate::{
    fee, is_liquidatable, payout, pnl, price::price, quantity, size, Config, Direction, Error, Key,
    PositionStatus, Trading,
};

const NOW: u64 = 1_000_000;
const UNIT: i128 = 10_000_000; // 1.0 with 7 decimals

#[test]
fn size_is_collateral_times_leverage() {
    assert_eq!(size(100 * UNIT, 10), 1_000 * UNIT);
}

#[test]
fn quantity_is_size_in_asset_units() {
    assert_eq!(quantity(1_000 * UNIT, 4_000_000), 2_500 * UNIT);
}

// 2 / 3 of a unit is 0.66666666...: the digits after the 7th are dropped.
#[test]
fn quantity_rounds_down() {
    assert_eq!(quantity(2, 3), 6_666_666);
}

#[test]
fn payout_is_collateral_plus_pnl_minus_fee() {
    assert_eq!(payout(100 * UNIT, 50 * UNIT, UNIT), 149 * UNIT);
    assert_eq!(payout(100 * UNIT, -90 * UNIT, UNIT), 9 * UNIT);
}

#[test]
fn payout_is_never_negative() {
    assert_eq!(payout(100 * UNIT, -150 * UNIT, UNIT), 0);
}

// Unreachable through the contract (D-5), so it is only checked here.
#[test]
fn fee_larger_than_what_is_left_takes_everything() {
    assert_eq!(payout(100 * UNIT, -100 * UNIT + 5, UNIT), 0);
}

#[test]
fn liquidatable_from_exactly_90_percent_loss() {
    let collateral = 100 * UNIT;

    assert!(!is_liquidatable(collateral, -90 * UNIT + 1));
    assert!(is_liquidatable(collateral, -90 * UNIT));
    assert!(is_liquidatable(collateral, -90 * UNIT - 1));
    assert!(!is_liquidatable(collateral, 90 * UNIT));
}

// 10x at 0.40: the liquidation price is 0.364 for a long and 0.436 for a short.
#[test]
fn liquidation_price_boundaries() {
    let (collateral, size, entry) = (100 * UNIT, 1_000 * UNIT, 4_000_000);
    let liquidated =
        |direction, price| is_liquidatable(collateral, pnl(direction, size, entry, price));

    assert!(!liquidated(Direction::Long, 3_640_001));
    assert!(liquidated(Direction::Long, 3_640_000));
    assert!(!liquidated(Direction::Short, 4_359_999));
    assert!(liquidated(Direction::Short, 4_360_000));
}

#[test]
fn fee_is_a_tenth_of_a_percent_of_size() {
    assert_eq!(fee(1_000 * UNIT), UNIT);
}

// The vault must never receive less than 0.1%.
#[test]
fn fee_rounds_up() {
    assert_eq!(fee(999), 1);
    assert_eq!(fee(1_000), 1);
    assert_eq!(fee(1_001), 2);
}

#[test]
fn long_pnl_follows_the_price() {
    let (size, entry) = (1_000 * UNIT, 4_000_000);

    assert_eq!(pnl(Direction::Long, size, entry, 4_400_000), 100 * UNIT);
    assert_eq!(pnl(Direction::Long, size, entry, 3_640_000), -90 * UNIT);
}

#[test]
fn short_pnl_is_reversed() {
    let (size, entry) = (1_000 * UNIT, 4_000_000);

    assert_eq!(pnl(Direction::Short, size, entry, 3_600_000), 100 * UNIT);
    assert_eq!(pnl(Direction::Short, size, entry, 4_360_000), -90 * UNIT);
}

#[test]
fn profit_is_capped_at_size() {
    let size = 1_000 * UNIT;

    assert_eq!(pnl(Direction::Long, size, 4_000_000, 10_000_000), size);
}

// 10 x 1/3 is 3.33: a profit becomes 3, a loss becomes 4.
#[test]
fn pnl_rounds_in_favor_of_the_vault() {
    assert_eq!(pnl(Direction::Long, 10, 3, 4), 3);
    assert_eq!(pnl(Direction::Long, 10, 3, 2), -4);
    assert_eq!(pnl(Direction::Short, 10, 3, 2), 3);
    assert_eq!(pnl(Direction::Short, 10, 3, 4), -4);
}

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

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{
        storage::Persistent as _, Address as _, EnvTestConfig, Events as _, IssuerFlags,
        Ledger as _, StellarAssetContract,
    },
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, Event as _, Symbol,
};
use vault::{Vault, VaultClient};

use crate::{
    fee, is_liquidatable, notional, payout, pnl, price::price, quantity, Change, ChangeCancelled,
    ChangeExecuted, ChangeProposed, CloseReason, Config, Direction, Error, Key, LegacyKey, Order,
    OrderCancelled, OrderExecuted, OrderSetted, PendingChange, Position, PositionClosed,
    PositionOpened, PositionRecord, PositionStatus, TpSlUpdated, Trading, TradingClient,
};

const NOW: u64 = 1_000_000;
const UNIT: i128 = 10_000_000; // 1.0 with 7 decimals

#[test]
fn notional_is_collateral_times_leverage() {
    assert_eq!(notional(100 * UNIT, 10), 1_000 * UNIT);
}

#[test]
fn quantity_is_notional_in_asset_units() {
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
    let (collateral, notional, entry) = (100 * UNIT, 1_000 * UNIT, 4_000_000);
    let liquidated =
        |direction, price| is_liquidatable(collateral, pnl(direction, notional, entry, price));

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
    let (notional, entry) = (1_000 * UNIT, 4_000_000);

    assert_eq!(pnl(Direction::Long, notional, entry, 4_400_000), 100 * UNIT);
    assert_eq!(pnl(Direction::Long, notional, entry, 3_640_000), -90 * UNIT);
}

#[test]
fn short_pnl_is_reversed() {
    let (notional, entry) = (1_000 * UNIT, 4_000_000);

    assert_eq!(
        pnl(Direction::Short, notional, entry, 3_600_000),
        100 * UNIT
    );
    assert_eq!(
        pnl(Direction::Short, notional, entry, 4_360_000),
        -90 * UNIT
    );
}

#[test]
fn profit_is_capped_at_notional() {
    let notional = 1_000 * UNIT;

    assert_eq!(
        pnl(Direction::Long, notional, 4_000_000, 10_000_000),
        notional
    );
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
    let side_cap: i128 = 100_000 * 10_000_000;

    let id = env.register(
        Trading,
        (
            admin.clone(),
            token.clone(),
            vault.clone(),
            oracle.clone(),
            side_cap,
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
            side_cap
        })
    );
}

#[test]
#[should_panic(expected = "side_cap must be positive")]
fn constructor_rejects_zero_side_cap() {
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

struct Market<'a> {
    trading: TradingClient<'a>,
    vault: VaultClient<'a>,
    token: TokenClient<'a>,
    admin: Address,
    trader: Address,
    oracle: MockOracleClient<'a>,
    asset: StellarAssetContract,
}

/// XLM at 0.40, a vault holding 10_000 tUSDC and a trader holding 1_000 tUSDC.
fn market(env: &Env) -> Market<'_> {
    market_with_cap(env, 100_000 * UNIT)
}

fn market_with_cap(env: &Env, side_cap: i128) -> Market<'_> {
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(env);
    let trader = Address::generate(env);
    let asset = env.register_stellar_asset_contract_v2(Address::generate(env));
    let token = asset.address();
    let oracle = env.register(MockOracle, ());
    MockOracleClient::new(env, &oracle).set(&symbol_short!("XLM"), &40_000_000_000_000, &NOW);

    let vault = VaultClient::new(env, &env.register(Vault, (admin.clone(), token.clone())));
    let trading = env.register(
        Trading,
        (
            admin.clone(),
            token.clone(),
            vault.address.clone(),
            oracle.clone(),
            side_cap,
        ),
    );
    vault.set_trading(&trading);

    let mint = StellarAssetClient::new(env, &token);
    mint.mint(&admin, &(10_000 * UNIT));
    mint.mint(&trader, &(1_000 * UNIT));
    vault.deposit(&(10_000 * UNIT));

    Market {
        trading: TradingClient::new(env, &trading),
        vault,
        token: TokenClient::new(env, &token),
        admin,
        trader,
        oracle: MockOracleClient::new(env, &oracle),
        asset,
    }
}

// Notional 1_000, fee 1: the collateral stays in `trading`, the fee goes to the vault.
#[test]
fn open_long_moves_collateral_and_fee_and_reserves_notional() {
    let env = Env::default();
    let m = market(&env);

    m.trading.open_position(
        &m.trader,
        &symbol_short!("XLM"),
        &Direction::Long,
        &(100 * UNIT),
        &10,
        &None,
    );

    assert_eq!(m.token.balance(&m.trader), 899 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 100 * UNIT);
    assert_eq!(m.vault.balances(), (10_001 * UNIT, 1_000 * UNIT));
}

fn open(m: &Market<'_>, direction: Direction) -> u64 {
    m.trading.open_position(
        &m.trader,
        &symbol_short!("XLM"),
        &direction,
        &(100 * UNIT),
        &10,
        &None,
    )
}

#[test]
fn open_position_stores_the_position_under_increasing_ids() {
    let env = Env::default();
    let m = market(&env);

    let first = open(&m, Direction::Long);
    let second = open(&m, Direction::Short);

    assert_eq!(first, 1);
    assert_eq!(second, 2);
    let stored: Option<PositionRecord> = env.as_contract(&m.trading.address, || {
        env.storage().persistent().get(&Key::Position(first))
    });
    assert_eq!(
        stored,
        Some(PositionRecord {
            position: Position {
                owner: m.trader,
                asset: symbol_short!("XLM"),
                direction: Direction::Long,
                size: 2_500 * UNIT,
                entry_price: 4_000_000,
                mark_price: 4_000_000,
                status: PositionStatus::Opened,
                open_ts: NOW,
                close_price: None,
                close_ts: None,
            },
            collateral: 100 * UNIT,
            leverage: 10,
            take_profit: None,
            stop_loss: None,
        })
    );
}

// D-1: 30 days at one ledger every 5 seconds.
#[test]
fn open_position_keeps_the_position_for_30_days() {
    let env = Env::default();
    let m = market(&env);

    let id = open(&m, Direction::Long);

    let ttl = env.as_contract(&m.trading.address, || {
        env.storage().persistent().get_ttl(&Key::Position(id))
    });
    assert_eq!(ttl, 30 * 17_280);
}

/// Opens an XLM position (price 0.40) and returns the contract's answer.
fn try_open(
    m: &Market<'_>,
    direction: Direction,
    collateral: i128,
    leverage: u32,
    acceptable_price: Option<i128>,
) -> Result<(), Error> {
    match m.trading.try_open_position(
        &m.trader,
        &symbol_short!("XLM"),
        &direction,
        &collateral,
        &leverage,
        &acceptable_price,
    ) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

#[test]
fn open_position_needs_at_least_10_tusdc() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        try_open(&m, Direction::Long, 10 * UNIT - 1, 10, None),
        Err(Error::CollateralTooSmall)
    );
    assert_eq!(
        try_open(&m, Direction::Long, -100 * UNIT, 10, None),
        Err(Error::CollateralTooSmall)
    );
    assert_eq!(try_open(&m, Direction::Long, 10 * UNIT, 10, None), Ok(()));
}

#[test]
fn open_position_takes_leverage_from_1_to_20() {
    let env = Env::default();
    let m = market(&env);

    for leverage in [0, 21] {
        assert_eq!(
            try_open(&m, Direction::Long, 100 * UNIT, leverage, None),
            Err(Error::InvalidLeverage)
        );
    }
    for leverage in [1, 20] {
        assert_eq!(
            try_open(&m, Direction::Long, 100 * UNIT, leverage, None),
            Ok(())
        );
    }
}

// D-13: a long buys, so it refuses a price above the limit.
#[test]
fn open_long_refuses_a_price_above_the_acceptable_price() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        try_open(&m, Direction::Long, 100 * UNIT, 10, Some(3_999_999)),
        Err(Error::PriceNotAcceptable)
    );
    assert_eq!(
        try_open(&m, Direction::Long, 100 * UNIT, 10, Some(4_000_000)),
        Ok(())
    );
}

// D-13: a short sells, so it refuses a price below the limit.
#[test]
fn open_short_refuses_a_price_below_the_acceptable_price() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        try_open(&m, Direction::Short, 100 * UNIT, 10, Some(4_000_001)),
        Err(Error::PriceNotAcceptable)
    );
    assert_eq!(
        try_open(&m, Direction::Short, 100 * UNIT, 10, Some(4_000_000)),
        Ok(())
    );
}

#[test]
fn open_position_refuses_a_stale_price() {
    let env = Env::default();
    let m = market(&env);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(
        try_open(&m, Direction::Long, 100 * UNIT, 10, None),
        Err(Error::PriceStale)
    );
}

// D-15 area: the cap counts notional, separately for each side.
#[test]
fn open_position_stops_at_the_side_cap() {
    let env = Env::default();
    let m = market_with_cap(&env, 3_000 * UNIT);

    assert_eq!(try_open(&m, Direction::Long, 100 * UNIT, 20, None), Ok(()));
    assert_eq!(try_open(&m, Direction::Long, 100 * UNIT, 10, None), Ok(()));
    assert_eq!(
        try_open(&m, Direction::Long, 10 * UNIT, 1, None),
        Err(Error::SideCapExceeded)
    );
    assert_eq!(try_open(&m, Direction::Short, 100 * UNIT, 20, None), Ok(()));
}

// The vault holds 10_000 and a notional of 12_000 could not be paid out.
#[test]
fn open_position_needs_free_funds_in_the_vault() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        try_open(&m, Direction::Long, 600 * UNIT, 20, None),
        Err(Error::InsufficientLiquidity)
    );
    assert_eq!(m.token.balance(&m.trader), 1_000 * UNIT);
    assert_eq!(m.vault.balances(), (10_000 * UNIT, 0));
}

#[test]
fn open_position_publishes_event() {
    let env = Env::default();
    let m = market(&env);

    let id = open(&m, Direction::Long);

    // The token and the vault publish their own events in the same call.
    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [PositionOpened {
            position_id: id,
            trader: m.trader,
            asset: symbol_short!("XLM"),
            direction: Direction::Long,
            collateral: 100 * UNIT,
            leverage: 10,
            notional: 1_000 * UNIT,
            quantity: 2_500 * UNIT,
            entry_price: 4_000_000,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

/// Opens 100 tUSDC at 10x at 0.40, then moves XLM to `price` (14 decimals) and closes.
/// Opening costs the trader 101 (leaving 899); the vault holds 10_001 and reserves 1_000.
fn open_then_close(m: &Market<'_>, direction: Direction, price: i128) -> u64 {
    let id = open(m, direction);
    m.oracle.set(&symbol_short!("XLM"), &price, &NOW);
    m.trading.close_position(&id, &None);
    id
}

// Profit 100, fee 1: payout 199, of which the vault pays 99.
#[test]
fn close_long_in_profit_pays_from_the_vault() {
    let env = Env::default();
    let m = market(&env);

    open_then_close(&m, Direction::Long, 44_000_000_000_000);

    assert_eq!(m.token.balance(&m.trader), 1_098 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (9_902 * UNIT, 0));
}

// Loss 50, fee 1: payout 49, the other 51 of the collateral goes to the vault.
#[test]
fn close_long_at_a_loss_sends_the_rest_to_the_vault() {
    let env = Env::default();
    let m = market(&env);

    open_then_close(&m, Direction::Long, 38_000_000_000_000);

    assert_eq!(m.token.balance(&m.trader), 948 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (10_052 * UNIT, 0));
}

// At 1.00 the raw profit is 1_500; it is capped at the notional, 1_000.
#[test]
fn close_long_caps_the_profit_at_the_notional() {
    let env = Env::default();
    let m = market(&env);

    open_then_close(&m, Direction::Long, 100_000_000_000_000);

    assert_eq!(m.token.balance(&m.trader), 1_998 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (9_002 * UNIT, 0));
}

#[test]
fn close_short_in_profit_when_the_price_falls() {
    let env = Env::default();
    let m = market(&env);

    open_then_close(&m, Direction::Short, 36_000_000_000_000);

    assert_eq!(m.token.balance(&m.trader), 1_098 * UNIT);
    assert_eq!(m.vault.balances(), (9_902 * UNIT, 0));
}

#[test]
fn close_position_records_how_it_ended() {
    let env = Env::default();
    let m = market(&env);

    let id = open_then_close(&m, Direction::Long, 44_000_000_000_000);

    let record: PositionRecord = env
        .as_contract(&m.trading.address, || {
            env.storage().persistent().get(&Key::Position(id))
        })
        .unwrap();
    assert_eq!(record.position.status, PositionStatus::Closed);
    assert_eq!(record.position.close_price, Some(4_400_000));
    assert_eq!(record.position.close_ts, Some(NOW));
}

#[test]
fn close_position_frees_exposure() {
    let env = Env::default();
    let m = market_with_cap(&env, 1_000 * UNIT);

    open_then_close(&m, Direction::Long, 40_000_000_000_000);

    assert_eq!(try_open(&m, Direction::Long, 100 * UNIT, 10, None), Ok(()));
}

#[test]
fn close_position_requires_the_owner_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    m.trading.close_position(&id, &None);
    assert!(env.auths().iter().any(|(signer, _)| *signer == m.trader));

    let second = open(&m, Direction::Long);
    env.set_auths(&[]);
    assert!(m.trading.try_close_position(&second, &None).is_err());
}

fn try_close(m: &Market<'_>, id: &u64, acceptable_price: Option<i128>) -> Result<(), Error> {
    match m.trading.try_close_position(id, &acceptable_price) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

#[test]
fn close_position_refuses_an_unknown_id() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(try_close(&m, &1, None), Err(Error::PositionNotFound));
}

// Closing twice would pay the trader twice.
#[test]
fn close_position_works_only_once() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    open(&m, Direction::Long); // its collateral and reserve must stay untouched

    assert_eq!(try_close(&m, &id, None), Ok(()));
    assert_eq!(try_close(&m, &id, None), Err(Error::PositionNotOpen));
    assert_eq!(m.token.balance(&m.trading.address), 100 * UNIT);
}

// D-13: closing a long sells, so it refuses a price below the limit.
#[test]
fn close_long_refuses_a_price_below_the_acceptable_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    assert_eq!(
        try_close(&m, &id, Some(4_000_001)),
        Err(Error::PriceNotAcceptable)
    );
    assert_eq!(try_close(&m, &id, Some(4_000_000)), Ok(()));
}

// D-13: closing a short buys, so it refuses a price above the limit.
#[test]
fn close_short_refuses_a_price_above_the_acceptable_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Short);

    assert_eq!(
        try_close(&m, &id, Some(3_999_999)),
        Err(Error::PriceNotAcceptable)
    );
    assert_eq!(try_close(&m, &id, Some(4_000_000)), Ok(()));
}

// D-5: at 90% loss only liquidation may end the position.
#[test]
fn close_position_is_refused_while_liquidatable() {
    let env = Env::default();
    let m = market(&env);
    let long = open(&m, Direction::Long);
    let short = open(&m, Direction::Short);
    let xlm = symbol_short!("XLM");

    m.oracle.set(&xlm, &36_400_000_000_000, &NOW);
    assert_eq!(try_close(&m, &long, None), Err(Error::PositionLiquidatable));
    m.oracle.set(&xlm, &43_600_000_000_000, &NOW);
    assert_eq!(
        try_close(&m, &short, None),
        Err(Error::PositionLiquidatable)
    );
    // One step inside the limit, the owner can still close.
    m.oracle.set(&xlm, &36_400_010_000_000, &NOW);
    assert_eq!(try_close(&m, &long, None), Ok(()));
}

// Profit 100, fee 1: one event says how the position ended.
#[test]
fn close_position_publishes_event() {
    let env = Env::default();
    let m = market(&env);

    let id = open_then_close(&m, Direction::Long, 44_000_000_000_000);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [PositionClosed {
            position_id: id,
            close_price: 4_400_000,
            close_ts: NOW,
            status: PositionStatus::Closed,
            pnl: 100 * UNIT,
            payout: 199 * UNIT,
            reason: CloseReason::Manual,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

// The indexer decodes these numbers.
#[test]
fn close_reason_numbers_are_fixed() {
    assert_eq!(CloseReason::Manual as u32, 0);
    assert_eq!(CloseReason::TakeProfit as u32, 1);
    assert_eq!(CloseReason::StopLoss as u32, 2);
    assert_eq!(CloseReason::Liquidation as u32, 3);
}

#[test]
fn open_position_requires_the_trader_signature() {
    let env = Env::default();
    let m = market(&env);

    open(&m, Direction::Long);
    assert!(env.auths().iter().any(|(signer, _)| *signer == m.trader));

    env.set_auths(&[]);
    assert!(m
        .trading
        .try_open_position(
            &m.trader,
            &symbol_short!("XLM"),
            &Direction::Long,
            &(100 * UNIT),
            &10,
            &None,
        )
        .is_err());
}

// Liquidation. 10x at 0.40: a long is liquidatable at 0.364, a short at 0.436.

fn try_liquidate(m: &Market<'_>, id: &u64) -> Result<(), Error> {
    match m.trading.try_liquidate(id) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

fn set_xlm(m: &Market<'_>, price: i128) {
    m.oracle.set(&symbol_short!("XLM"), &price, &NOW);
}

#[test]
fn liquidate_long_from_exactly_90_percent_loss() {
    let env = Env::default();
    let m = market(&env);
    let first = open(&m, Direction::Long);
    let second = open(&m, Direction::Long);

    set_xlm(&m, 36_400_010_000_000);
    assert_eq!(try_liquidate(&m, &first), Err(Error::NotLiquidatable));
    set_xlm(&m, 36_400_000_000_000);
    assert_eq!(try_liquidate(&m, &first), Ok(()));
    set_xlm(&m, 36_399_990_000_000);
    assert_eq!(try_liquidate(&m, &second), Ok(()));
}

#[test]
fn liquidate_short_from_exactly_90_percent_loss() {
    let env = Env::default();
    let m = market(&env);
    let first = open(&m, Direction::Short);
    let second = open(&m, Direction::Short);

    set_xlm(&m, 43_599_990_000_000);
    assert_eq!(try_liquidate(&m, &first), Err(Error::NotLiquidatable));
    set_xlm(&m, 43_600_000_000_000);
    assert_eq!(try_liquidate(&m, &first), Ok(()));
    set_xlm(&m, 43_600_010_000_000);
    assert_eq!(try_liquidate(&m, &second), Ok(()));
}

// The trader paid 101 to open and gets nothing back: the vault keeps all 100, with no closing fee.
#[test]
fn liquidate_gives_the_collateral_to_the_vault() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 36_400_000_000_000);

    m.trading.liquidate(&id);

    assert_eq!(m.token.balance(&m.trader), 899 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (10_101 * UNIT, 0));
}

#[test]
fn liquidate_records_how_the_position_ended() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 36_200_000_000_000);

    m.trading.liquidate(&id);

    let record: PositionRecord = env
        .as_contract(&m.trading.address, || {
            env.storage().persistent().get(&Key::Position(id))
        })
        .unwrap();
    assert_eq!(record.position.status, PositionStatus::Liquidated);
    assert_eq!(record.position.close_price, Some(3_620_000));
    assert_eq!(record.position.close_ts, Some(NOW));
}

// A short can lose more than its collateral: at 0.46 the loss is 150, the event says so,
// and the vault still only gets the 100 that was posted.
#[test]
fn liquidate_publishes_the_loss_at_the_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Short);
    set_xlm(&m, 46_000_000_000_000);

    m.trading.liquidate(&id);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [PositionClosed {
            position_id: id,
            close_price: 4_600_000,
            close_ts: NOW,
            status: PositionStatus::Liquidated,
            pnl: -150 * UNIT,
            payout: 0,
            reason: CloseReason::Liquidation,
        }
        .to_xdr(&env, &m.trading.address)]
    );
    assert_eq!(m.vault.balances(), (10_101 * UNIT, 0));
}

#[test]
fn liquidate_needs_no_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 36_400_000_000_000);
    env.set_auths(&[]);

    assert_eq!(try_liquidate(&m, &id), Ok(()));
}

// A liquidation pays the trader nothing, so it must not depend on the trader being able to
// receive: even a transfer of 0 fails to a frozen account (or one without a trustline).
#[test]
fn liquidate_does_not_touch_the_trader_account() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    m.asset.issuer().set_flag(IssuerFlags::RevocableFlag);
    StellarAssetClient::new(&env, &m.token.address).set_authorized(&m.trader, &false);
    assert!(m
        .token
        .try_transfer(&m.trading.address, &m.trader, &0)
        .is_err());
    set_xlm(&m, 36_400_000_000_000);

    assert_eq!(try_liquidate(&m, &id), Ok(()));
}

#[test]
fn liquidate_frees_exposure() {
    let env = Env::default();
    let m = market_with_cap(&env, 1_000 * UNIT);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 36_400_000_000_000);

    m.trading.liquidate(&id);

    assert_eq!(try_open(&m, Direction::Long, 100 * UNIT, 10, None), Ok(()));
}

#[test]
fn liquidate_refuses_an_unknown_or_ended_position() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    let closed = open(&m, Direction::Long);
    m.trading.close_position(&closed, &None);
    set_xlm(&m, 36_400_000_000_000);

    assert_eq!(try_liquidate(&m, &99), Err(Error::PositionNotFound));
    assert_eq!(try_liquidate(&m, &closed), Err(Error::PositionNotOpen));
    assert_eq!(try_liquidate(&m, &id), Ok(()));
    assert_eq!(try_liquidate(&m, &id), Err(Error::PositionNotOpen));
    assert_eq!(try_close(&m, &id, None), Err(Error::PositionNotOpen));
}

#[test]
fn liquidate_refuses_a_stale_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 36_400_000_000_000);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(try_liquidate(&m, &id), Err(Error::PriceStale));
}

// Limit orders. Each order here is 100 tUSDC at 10x: notional 1_000, fee 1.

/// An XLM limit order; the price is 7 decimals, as stored.
fn place(m: &Market<'_>, direction: Direction, limit_price: i128) -> u64 {
    m.trading.limit_order(
        &m.trader,
        &symbol_short!("XLM"),
        &direction,
        &(100 * UNIT),
        &10,
        &limit_price,
    )
}

// D-4: the fee waits in `trading` with the collateral, and the vault reserves nothing yet.
#[test]
fn limit_order_takes_collateral_and_fee() {
    let env = Env::default();
    let m = market(&env);

    place(&m, Direction::Long, 3_800_000);

    assert_eq!(m.token.balance(&m.trader), 899 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 101 * UNIT);
    assert_eq!(m.vault.balances(), (10_000 * UNIT, 0));
}

#[test]
fn limit_order_stores_the_order_under_increasing_ids() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(place(&m, Direction::Long, 3_800_000), 1);
    assert_eq!(place(&m, Direction::Short, 4_200_000), 2);

    let stored: Option<Order> = env.as_contract(&m.trading.address, || {
        env.storage().persistent().get(&Key::Order(1))
    });
    assert_eq!(
        stored,
        Some(Order {
            owner: m.trader,
            asset: symbol_short!("XLM"),
            direction: Direction::Long,
            collateral: 100 * UNIT,
            leverage: 10,
            limit_price: 3_800_000,
        })
    );
}

// D-1: 30 days, as for positions.
#[test]
fn limit_order_keeps_the_order_for_30_days() {
    let env = Env::default();
    let m = market(&env);

    let id = place(&m, Direction::Long, 3_800_000);

    let ttl = env.as_contract(&m.trading.address, || {
        env.storage().persistent().get_ttl(&Key::Order(id))
    });
    assert_eq!(ttl, 30 * 17_280);
}

#[test]
fn limit_order_publishes_event() {
    let env = Env::default();
    let m = market(&env);

    let id = place(&m, Direction::Long, 3_800_000);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [OrderSetted {
            order_id: id,
            trader: m.trader,
            asset: symbol_short!("XLM"),
            direction: Direction::Long,
            collateral: 100 * UNIT,
            leverage: 10,
            limit_price: 3_800_000,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

#[test]
fn limit_order_requires_the_trader_signature() {
    let env = Env::default();
    let m = market(&env);

    place(&m, Direction::Long, 3_800_000);
    assert!(env.auths().iter().any(|(signer, _)| *signer == m.trader));

    env.set_auths(&[]);
    assert!(m
        .trading
        .try_limit_order(
            &m.trader,
            &symbol_short!("XLM"),
            &Direction::Long,
            &(100 * UNIT),
            &10,
            &3_800_000,
        )
        .is_err());
}

// Like `NextPosition`: a counter in persistent storage could be archived on its own.
#[test]
fn limit_order_counts_ids_in_instance_storage() {
    let env = Env::default();
    let m = market(&env);

    place(&m, Direction::Long, 3_800_000);

    let next: Option<u64> = env.as_contract(&m.trading.address, || {
        env.storage().instance().get(&Key::NextOrder)
    });
    assert_eq!(next, Some(1));
}

/// Places a long limit order and returns the contract's answer.
fn try_place(
    m: &Market<'_>,
    asset: Symbol,
    collateral: i128,
    leverage: u32,
    limit_price: i128,
) -> Result<(), Error> {
    match m.trading.try_limit_order(
        &m.trader,
        &asset,
        &Direction::Long,
        &collateral,
        &leverage,
        &limit_price,
    ) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

#[test]
fn limit_order_needs_at_least_10_tusdc() {
    let env = Env::default();
    let m = market(&env);
    let xlm = symbol_short!("XLM");

    for collateral in [10 * UNIT - 1, -100 * UNIT] {
        assert_eq!(
            try_place(&m, xlm.clone(), collateral, 10, 3_800_000),
            Err(Error::CollateralTooSmall)
        );
    }
    assert_eq!(try_place(&m, xlm, 10 * UNIT, 10, 3_800_000), Ok(()));
}

#[test]
fn limit_order_takes_leverage_from_1_to_20() {
    let env = Env::default();
    let m = market(&env);
    let xlm = symbol_short!("XLM");

    for leverage in [0, 21] {
        assert_eq!(
            try_place(&m, xlm.clone(), 100 * UNIT, leverage, 3_800_000),
            Err(Error::InvalidLeverage)
        );
    }
    for leverage in [1, 20] {
        assert_eq!(
            try_place(&m, xlm.clone(), 100 * UNIT, leverage, 3_800_000),
            Ok(())
        );
    }
}

// An order on an asset we do not trade could never execute.
#[test]
fn limit_order_refuses_an_unknown_market() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        try_place(&m, symbol_short!("DOGE"), 100 * UNIT, 10, 3_800_000),
        Err(Error::UnknownMarket)
    );
}

#[test]
fn limit_order_needs_a_positive_limit_price() {
    let env = Env::default();
    let m = market(&env);

    for limit_price in [0, -1] {
        assert_eq!(
            try_place(&m, symbol_short!("XLM"), 100 * UNIT, 10, limit_price),
            Err(Error::InvalidAmount)
        );
    }
}

// D-15: only the order itself is compared with the cap; open exposure is checked at execution.
#[test]
fn limit_order_refuses_a_notional_above_the_side_cap() {
    let env = Env::default();
    let m = market_with_cap(&env, 1_000 * UNIT);
    let xlm = symbol_short!("XLM");
    open(&m, Direction::Long); // the long side is now full

    assert_eq!(
        try_place(&m, xlm.clone(), 100 * UNIT, 11, 3_800_000),
        Err(Error::SideCapExceeded)
    );
    assert_eq!(try_place(&m, xlm, 100 * UNIT, 10, 3_800_000), Ok(()));
}

// The order waits for its price, so placing it needs none.
#[test]
fn limit_order_reads_no_price() {
    let env = Env::default();
    let m = market(&env);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(
        try_place(&m, symbol_short!("XLM"), 100 * UNIT, 10, 3_800_000),
        Ok(())
    );
}

fn try_cancel(m: &Market<'_>, order_id: u64) -> Result<(), Error> {
    match m.trading.try_cancel_limit(&order_id) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

// D-4: collateral and fee both come back.
#[test]
fn cancel_limit_returns_collateral_and_fee() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 3_800_000);

    m.trading.cancel_limit(&id);

    assert_eq!(m.token.balance(&m.trader), 1_000 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (10_000 * UNIT, 0));
}

// A second cancel would pay out money that belongs to the other order.
#[test]
fn cancel_limit_works_only_once() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 3_800_000);
    place(&m, Direction::Long, 3_800_000);

    assert_eq!(try_cancel(&m, id), Ok(()));
    assert_eq!(try_cancel(&m, id), Err(Error::OrderNotPending));
    assert_eq!(try_cancel(&m, 99), Err(Error::OrderNotPending));
    assert_eq!(m.token.balance(&m.trading.address), 101 * UNIT);
}

#[test]
fn cancel_limit_removes_the_order() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 3_800_000);

    m.trading.cancel_limit(&id);

    let exists = env.as_contract(&m.trading.address, || {
        env.storage().persistent().has(&Key::Order(id))
    });
    assert!(!exists);
}

#[test]
fn cancel_limit_publishes_event() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 3_800_000);

    m.trading.cancel_limit(&id);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [OrderCancelled { order_id: id }.to_xdr(&env, &m.trading.address)]
    );
}

#[test]
fn cancel_limit_requires_the_owner_signature() {
    let env = Env::default();
    let m = market(&env);
    let first = place(&m, Direction::Long, 3_800_000);
    let second = place(&m, Direction::Long, 3_800_000);

    m.trading.cancel_limit(&first);
    assert!(env.auths().iter().any(|(signer, _)| *signer == m.trader));

    env.set_auths(&[]);
    assert!(m.trading.try_cancel_limit(&second).is_err());
}

// Execution. The market starts at 0.40; `place` sizes every order at 100 tUSDC and 10x.

fn try_execute(m: &Market<'_>, order_id: u64) -> Result<(), Error> {
    match m.trading.try_execute_limit(&order_id) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

fn order_exists(env: &Env, m: &Market<'_>, order_id: u64) -> bool {
    env.as_contract(&m.trading.address, || {
        env.storage().persistent().has(&Key::Order(order_id))
    })
}

#[test]
fn execute_limit_long_fires_at_or_below_the_limit_price() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 3_800_000);

    set_xlm(&m, 38_000_010_000_000);
    assert_eq!(try_execute(&m, id), Err(Error::TriggerNotReached));
    set_xlm(&m, 38_000_000_000_000);
    assert_eq!(try_execute(&m, id), Ok(()));
}

#[test]
fn execute_limit_short_fires_at_or_above_the_limit_price() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Short, 4_200_000);

    set_xlm(&m, 41_999_990_000_000);
    assert_eq!(try_execute(&m, id), Err(Error::TriggerNotReached));
    set_xlm(&m, 42_000_000_000_000);
    assert_eq!(try_execute(&m, id), Ok(()));
}

// The limit is 0.38 but the price fell to 0.35: the trader gets the better one.
#[test]
fn execute_limit_opens_at_the_current_price() {
    let env = Env::default();
    let m = market(&env);
    let order_id = place(&m, Direction::Long, 3_800_000);
    set_xlm(&m, 35_000_000_000_000);

    let id = m.trading.execute_limit(&order_id);

    assert_eq!(id, 1);
    let stored: Option<PositionRecord> = env.as_contract(&m.trading.address, || {
        env.storage().persistent().get(&Key::Position(id))
    });
    assert_eq!(
        stored,
        Some(PositionRecord {
            position: Position {
                owner: m.trader,
                asset: symbol_short!("XLM"),
                direction: Direction::Long,
                size: quantity(1_000 * UNIT, 3_500_000),
                entry_price: 3_500_000,
                mark_price: 3_500_000,
                status: PositionStatus::Opened,
                open_ts: NOW,
                close_price: None,
                close_ts: None,
            },
            collateral: 100 * UNIT,
            leverage: 10,
            take_profit: None,
            stop_loss: None,
        })
    );
}

#[test]
fn execute_limit_sends_the_fee_to_the_vault_and_reserves_notional() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);

    m.trading.execute_limit(&id);

    assert_eq!(m.token.balance(&m.trader), 899 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 100 * UNIT);
    assert_eq!(m.vault.balances(), (10_001 * UNIT, 1_000 * UNIT));
}

// Executing twice would open two positions with one deposit.
#[test]
fn an_executed_order_cannot_be_executed_or_cancelled() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);
    place(&m, Direction::Long, 4_000_000); // its money must stay untouched

    assert_eq!(try_execute(&m, id), Ok(()));
    assert_eq!(try_execute(&m, id), Err(Error::OrderNotPending));
    assert_eq!(try_cancel(&m, id), Err(Error::OrderNotPending));
    assert_eq!(m.token.balance(&m.trading.address), 201 * UNIT);
}

#[test]
fn execute_limit_refuses_a_cancelled_or_unknown_order() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);
    m.trading.cancel_limit(&id);

    assert_eq!(try_execute(&m, id), Err(Error::OrderNotPending));
    assert_eq!(try_execute(&m, 99), Err(Error::OrderNotPending));
}

#[test]
fn execute_limit_needs_no_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);
    env.set_auths(&[]);

    assert_eq!(try_execute(&m, id), Ok(()));
}

// D-15: a full side leaves the order waiting, with its money.
#[test]
fn execute_limit_keeps_the_order_while_the_side_is_full() {
    let env = Env::default();
    let m = market_with_cap(&env, 1_000 * UNIT);
    let id = place(&m, Direction::Long, 4_000_000);
    let filler = open(&m, Direction::Long);

    assert_eq!(try_execute(&m, id), Err(Error::SideCapExceeded));
    assert!(order_exists(&env, &m, id));
    assert_eq!(m.token.balance(&m.trading.address), 201 * UNIT);

    m.trading.close_position(&filler, &None);
    assert_eq!(try_execute(&m, id), Ok(()));
}

#[test]
fn execute_limit_keeps_the_order_when_the_vault_lacks_funds() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);
    m.vault.withdraw(&(10_000 * UNIT));

    assert_eq!(try_execute(&m, id), Err(Error::InsufficientLiquidity));
    assert!(order_exists(&env, &m, id));
    assert_eq!(m.token.balance(&m.trading.address), 101 * UNIT);
    assert_eq!(m.vault.balances(), (0, 0));
}

#[test]
fn execute_limit_refuses_a_stale_price() {
    let env = Env::default();
    let m = market(&env);
    let id = place(&m, Direction::Long, 4_000_000);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(try_execute(&m, id), Err(Error::PriceStale));
    assert!(order_exists(&env, &m, id));
}

// The indexer needs the position row before the order can point to it.
#[test]
fn execute_limit_publishes_position_opened_then_order_executed() {
    let env = Env::default();
    let m = market(&env);
    let order_id = place(&m, Direction::Long, 4_000_000);

    let id = m.trading.execute_limit(&order_id);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [
            PositionOpened {
                position_id: id,
                trader: m.trader,
                asset: symbol_short!("XLM"),
                direction: Direction::Long,
                collateral: 100 * UNIT,
                leverage: 10,
                notional: 1_000 * UNIT,
                quantity: 2_500 * UNIT,
                entry_price: 4_000_000,
            }
            .to_xdr(&env, &m.trading.address),
            OrderExecuted {
                order_id,
                position_id: id,
            }
            .to_xdr(&env, &m.trading.address),
        ]
    );
}

// TP/SL. Positions are 100 tUSDC at 10x at 0.40: liquidation at 0.364 (long) or 0.436 (short).

fn try_set(
    m: &Market<'_>,
    id: &u64,
    take_profit: Option<i128>,
    stop_loss: Option<i128>,
) -> Result<(), Error> {
    match m.trading.try_set_tp_sl(id, &take_profit, &stop_loss) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

fn levels(env: &Env, m: &Market<'_>, id: &u64) -> (Option<i128>, Option<i128>) {
    let record: PositionRecord = env
        .as_contract(&m.trading.address, || {
            env.storage().persistent().get(&Key::Position(*id))
        })
        .unwrap();
    (record.take_profit, record.stop_loss)
}

// D-12: what is sent is what is stored, so an empty value clears that level.
#[test]
fn set_tp_sl_stores_exactly_what_is_sent() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    m.trading.set_tp_sl(&id, &Some(4_400_000), &Some(3_800_000));
    assert_eq!(levels(&env, &m, &id), (Some(4_400_000), Some(3_800_000)));
    m.trading.set_tp_sl(&id, &None, &Some(3_700_000));
    assert_eq!(levels(&env, &m, &id), (None, Some(3_700_000)));
    m.trading.set_tp_sl(&id, &None, &None);
    assert_eq!(levels(&env, &m, &id), (None, None));
}

#[test]
fn set_tp_sl_refuses_the_wrong_side_of_the_entry_price() {
    let env = Env::default();
    let m = market(&env);
    let long = open(&m, Direction::Long);
    let short = open(&m, Direction::Short);

    for (id, take_profit, stop_loss) in [
        (&long, Some(4_000_000), None),
        (&long, None, Some(4_000_000)),
        (&short, Some(4_000_000), None),
        (&short, None, Some(4_000_000)),
    ] {
        assert_eq!(
            try_set(&m, id, take_profit, stop_loss),
            Err(Error::InvalidTrigger)
        );
    }
    assert_eq!(try_set(&m, &long, Some(4_000_001), Some(3_999_999)), Ok(()));
    assert_eq!(
        try_set(&m, &short, Some(3_999_999), Some(4_000_001)),
        Ok(())
    );
}

// D-11: a stop loss there would never run, because liquidation wins.
#[test]
fn set_tp_sl_refuses_a_stop_loss_at_or_beyond_liquidation() {
    let env = Env::default();
    let m = market(&env);
    let long = open(&m, Direction::Long);
    let short = open(&m, Direction::Short);

    for (id, stop_loss) in [(&long, 3_640_000), (&short, 4_360_000)] {
        assert_eq!(
            try_set(&m, id, None, Some(stop_loss)),
            Err(Error::InvalidTrigger)
        );
    }
    assert_eq!(try_set(&m, &long, None, Some(3_640_001)), Ok(()));
    assert_eq!(try_set(&m, &short, None, Some(4_359_999)), Ok(()));
}

#[test]
fn set_tp_sl_refuses_a_level_that_is_not_positive() {
    let env = Env::default();
    let m = market(&env);
    let long = open(&m, Direction::Long);
    let short = open(&m, Direction::Short);

    for level in [0, -1] {
        assert_eq!(
            try_set(&m, &short, Some(level), None),
            Err(Error::InvalidTrigger)
        );
        assert_eq!(
            try_set(&m, &long, None, Some(level)),
            Err(Error::InvalidTrigger)
        );
    }
}

// The pnl of such a level does not fit in i128; it must be refused, not crash.
#[test]
fn set_tp_sl_refuses_an_extreme_stop_loss() {
    let env = Env::default();
    let m = market(&env);
    let long = open(&m, Direction::Long);
    let short = open(&m, Direction::Short);

    for (id, stop_loss) in [(&long, i128::MIN), (&short, i128::MAX)] {
        assert_eq!(
            try_set(&m, id, None, Some(stop_loss)),
            Err(Error::InvalidTrigger)
        );
    }
}

#[test]
fn set_tp_sl_refuses_an_unknown_or_ended_position() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    m.trading.close_position(&id, &None);

    assert_eq!(try_set(&m, &99, None, None), Err(Error::PositionNotFound));
    assert_eq!(
        try_set(&m, &id, Some(4_400_000), None),
        Err(Error::PositionNotOpen)
    );
}

#[test]
fn set_tp_sl_requires_the_owner_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    m.trading.set_tp_sl(&id, &Some(4_400_000), &None);
    assert!(env.auths().iter().any(|(signer, _)| *signer == m.trader));

    env.set_auths(&[]);
    assert!(m
        .trading
        .try_set_tp_sl(&id, &Some(4_500_000), &None)
        .is_err());
}

// The market is stale and already past the level: both are fine, the keeper handles it.
#[test]
fn set_tp_sl_reads_no_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 50_000_000_000_000);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(try_set(&m, &id, Some(4_400_000), None), Ok(()));
}

#[test]
fn set_tp_sl_publishes_event() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    m.trading.set_tp_sl(&id, &Some(4_400_000), &None);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [TpSlUpdated {
            position_id: id,
            take_profit: Some(4_400_000),
            stop_loss: None,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

// Execution. The market starts at 0.40. A long takes profit at 0.44 and stops at 0.38,
// a short takes profit at 0.36 and stops at 0.42.

fn try_execute_tp_sl(m: &Market<'_>, id: &u64) -> Result<(), Error> {
    match m.trading.try_execute_tp_sl(id) {
        Ok(_) => Ok(()),
        Err(error) => Err(error.unwrap()),
    }
}

fn open_with_levels(m: &Market<'_>, direction: Direction) -> u64 {
    let id = open(m, direction);
    let (take_profit, stop_loss) = match direction {
        Direction::Long => (4_400_000, 3_800_000),
        Direction::Short => (3_600_000, 4_200_000),
    };
    m.trading
        .set_tp_sl(&id, &Some(take_profit), &Some(stop_loss));
    id
}

#[test]
fn execute_tp_sl_long_fires_at_either_level() {
    let env = Env::default();
    let m = market(&env);
    let first = open_with_levels(&m, Direction::Long);
    let second = open_with_levels(&m, Direction::Long);

    for price in [43_999_990_000_000, 38_000_010_000_000] {
        set_xlm(&m, price);
        assert_eq!(try_execute_tp_sl(&m, &first), Err(Error::TriggerNotReached));
    }
    set_xlm(&m, 44_000_000_000_000);
    assert_eq!(try_execute_tp_sl(&m, &first), Ok(()));
    set_xlm(&m, 38_000_000_000_000);
    assert_eq!(try_execute_tp_sl(&m, &second), Ok(()));
}

#[test]
fn execute_tp_sl_short_fires_at_either_level() {
    let env = Env::default();
    let m = market(&env);
    let first = open_with_levels(&m, Direction::Short);
    let second = open_with_levels(&m, Direction::Short);

    for price in [36_000_010_000_000, 41_999_990_000_000] {
        set_xlm(&m, price);
        assert_eq!(try_execute_tp_sl(&m, &first), Err(Error::TriggerNotReached));
    }
    set_xlm(&m, 36_000_000_000_000);
    assert_eq!(try_execute_tp_sl(&m, &first), Ok(()));
    set_xlm(&m, 42_000_000_000_000);
    assert_eq!(try_execute_tp_sl(&m, &second), Ok(()));
}

// The same money as a manual close: profit 100, closing fee 1.
#[test]
fn execute_tp_sl_pays_like_a_manual_close() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 44_000_000_000_000);

    m.trading.execute_tp_sl(&id);

    assert_eq!(m.token.balance(&m.trader), 1_098 * UNIT);
    assert_eq!(m.token.balance(&m.trading.address), 0);
    assert_eq!(m.vault.balances(), (9_902 * UNIT, 0));
}

#[test]
fn execute_tp_sl_publishes_take_profit() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 44_000_000_000_000);

    m.trading.execute_tp_sl(&id);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [PositionClosed {
            position_id: id,
            close_price: 4_400_000,
            close_ts: NOW,
            status: PositionStatus::Closed,
            pnl: 100 * UNIT,
            payout: 199 * UNIT,
            reason: CloseReason::TakeProfit,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

// The price gapped past the stop loss at 0.38: it closes at the current 0.37.
#[test]
fn execute_tp_sl_publishes_stop_loss_at_the_current_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 37_000_000_000_000);

    m.trading.execute_tp_sl(&id);

    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [PositionClosed {
            position_id: id,
            close_price: 3_700_000,
            close_ts: NOW,
            status: PositionStatus::Closed,
            pnl: -75 * UNIT,
            payout: 24 * UNIT,
            reason: CloseReason::StopLoss,
        }
        .to_xdr(&env, &m.trading.address)]
    );
}

#[test]
fn execute_tp_sl_needs_a_level() {
    let env = Env::default();
    let m = market(&env);
    let never_set = open(&m, Direction::Long);
    let cleared = open_with_levels(&m, Direction::Long);
    m.trading.set_tp_sl(&cleared, &None, &None);
    set_xlm(&m, 44_000_000_000_000);

    for id in [never_set, cleared] {
        assert_eq!(try_execute_tp_sl(&m, &id), Err(Error::TriggerNotReached));
    }
}

// Executing twice would pay the trader twice.
#[test]
fn execute_tp_sl_refuses_an_unknown_or_ended_position() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    let closed = open_with_levels(&m, Direction::Long);
    m.trading.close_position(&closed, &None);
    set_xlm(&m, 44_000_000_000_000);

    assert_eq!(try_execute_tp_sl(&m, &99), Err(Error::PositionNotFound));
    assert_eq!(try_execute_tp_sl(&m, &closed), Err(Error::PositionNotOpen));
    assert_eq!(try_execute_tp_sl(&m, &id), Ok(()));
    assert_eq!(try_execute_tp_sl(&m, &id), Err(Error::PositionNotOpen));
}

// D-5: past the stop loss and at 90% loss, only liquidation may end the position.
#[test]
fn execute_tp_sl_is_refused_while_liquidatable() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 36_400_000_000_000);

    assert_eq!(try_execute_tp_sl(&m, &id), Err(Error::PositionLiquidatable));
}

#[test]
fn execute_tp_sl_needs_no_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 44_000_000_000_000);
    env.set_auths(&[]);

    assert_eq!(try_execute_tp_sl(&m, &id), Ok(()));
}

#[test]
fn execute_tp_sl_refuses_a_stale_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open_with_levels(&m, Direction::Long);
    set_xlm(&m, 44_000_000_000_000);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(try_execute_tp_sl(&m, &id), Err(Error::PriceStale));
}

/// What `open` creates: 100 at 10x and 0.40, so 2_500 XLM.
fn opened_long(m: &Market<'_>) -> Position {
    Position {
        owner: m.trader.clone(),
        asset: symbol_short!("XLM"),
        direction: Direction::Long,
        size: 2_500 * UNIT,
        entry_price: 4_000_000,
        mark_price: 4_000_000,
        status: PositionStatus::Opened,
        open_ts: NOW,
        close_price: None,
        close_ts: None,
    }
}

fn try_get(m: &Market<'_>, id: &u64) -> Result<Position, Error> {
    match m.trading.try_get_position(id) {
        Ok(position) => Ok(position.unwrap()),
        Err(error) => Err(error.unwrap()),
    }
}

#[test]
fn get_position_marks_an_open_position_at_the_current_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 44_000_000_000_000);

    assert_eq!(
        try_get(&m, &id),
        Ok(Position {
            mark_price: 4_400_000,
            ..opened_long(&m)
        })
    );
}

// D-3: a view moves no money, so an old price is better than no answer.
#[test]
fn get_position_accepts_a_stale_price() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    env.ledger().set_timestamp(NOW + 601);

    assert_eq!(try_get(&m, &id), Ok(opened_long(&m)));
}

#[test]
fn get_position_returns_an_ended_position_as_stored() {
    let env = Env::default();
    let m = market(&env);
    let id = open_then_close(&m, Direction::Long, 44_000_000_000_000);
    set_xlm(&m, 50_000_000_000_000);

    assert_eq!(
        try_get(&m, &id),
        Ok(Position {
            status: PositionStatus::Closed,
            close_price: Some(4_400_000),
            close_ts: Some(NOW),
            ..opened_long(&m)
        })
    );
}

#[test]
fn get_position_refuses_an_unknown_id() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(try_get(&m, &1), Err(Error::PositionNotFound));
}

#[test]
fn get_position_needs_a_usable_price_while_open() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    set_xlm(&m, 0);

    assert_eq!(try_get(&m, &id), Err(Error::PriceUnavailable));
}

/// xorshift: the same seed replays the same calls, so a failure can be debugged.
fn random(state: &mut u64, below: u64) -> u64 {
    *state ^= *state << 13;
    *state ^= *state >> 7;
    *state ^= *state << 17;
    *state % below
}

/// The vault reserves exactly the open notional, and `trading` holds exactly what it owes back:
/// open collateral plus the collateral and fee of pending orders.
fn check_funds(env: &Env, m: &Market<'_>, positions: u64, orders: u64, context: (u64, u32)) {
    let (mut held, mut open_notional) = (0, 0);
    env.as_contract(&m.trading.address, || {
        let storage = env.storage().persistent();
        for n in 1..=positions {
            let record: PositionRecord = storage.get(&Key::Position(n)).unwrap();
            if record.position.status == PositionStatus::Opened {
                held += record.collateral;
                open_notional += notional(record.collateral, record.leverage);
            }
        }
        for n in 1..=orders {
            if let Some(order) = storage.get::<_, Order>(&Key::Order(n)) {
                held +=
                    order.collateral + (order.collateral * order.leverage as i128 + 999) / 1_000;
            }
        }
    });

    let (capital, reserved) = m.vault.balances();
    assert!(reserved <= capital, "(seed, step) = {context:?}");
    assert_eq!(reserved, open_notional, "(seed, step) = {context:?}");
    assert_eq!(
        m.token.balance(&m.trading.address),
        held,
        "(seed, step) = {context:?}"
    );
}

#[test]
fn random_calls_keep_the_funds_consistent() {
    const CALLS: usize = 8;
    let mut succeeded = [0_u32; CALLS];

    for seed in 1..=5_u64 {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        // Low enough that a side and the vault both fill up now and then.
        let m = market_with_cap(&env, 8_000 * UNIT);
        StellarAssetClient::new(&env, &m.token.address).mint(&m.trader, &(100_000 * UNIT));
        let mut state = seed;
        let mut price: i128 = 40_000_000_000_000;
        let (mut positions, mut orders) = (0_u64, 0_u64);

        for step in 0..300 {
            price = (price * (90 + random(&mut state, 21) as i128) / 100)
                .clamp(20_000_000_000_000, 80_000_000_000_000);
            set_xlm(&m, price);
            let mark = price / 10_000_000;

            let direction = if random(&mut state, 2) == 0 {
                Direction::Long
            } else {
                Direction::Short
            };
            let collateral = (10 + random(&mut state, 91) as i128) * UNIT;
            let leverage = 1 + random(&mut state, 20) as u32;
            // One of the newest ids; older ones are mostly ended already.
            let position = positions.saturating_sub(random(&mut state, 8));
            let order = orders.saturating_sub(random(&mut state, 8));
            let call = random(&mut state, CALLS as u64) as usize;

            // Refused calls are expected; they must leave the funds consistent too.
            let ok = match call {
                0 => m
                    .trading
                    .try_open_position(
                        &m.trader,
                        &symbol_short!("XLM"),
                        &direction,
                        &collateral,
                        &leverage,
                        &None,
                    )
                    .is_ok()
                    .then(|| positions += 1)
                    .is_some(),
                1 => m.trading.try_close_position(&position, &None).is_ok(),
                2 => m.trading.try_liquidate(&position).is_ok(),
                3 => {
                    let limit = mark * (95 + random(&mut state, 11) as i128) / 100;
                    m.trading
                        .try_limit_order(
                            &m.trader,
                            &symbol_short!("XLM"),
                            &direction,
                            &collateral,
                            &leverage,
                            &limit,
                        )
                        .is_ok()
                        .then(|| orders += 1)
                        .is_some()
                }
                4 => m.trading.try_cancel_limit(&order).is_ok(),
                5 => m
                    .trading
                    .try_execute_limit(&order)
                    .is_ok()
                    .then(|| positions += 1)
                    .is_some(),
                6 => {
                    // Both sides of the price, so some are refused and some are accepted.
                    let level = mark * (95 + random(&mut state, 11) as i128) / 100;
                    let (tp, sl) = if random(&mut state, 2) == 0 {
                        (Some(level), None)
                    } else {
                        (None, Some(level))
                    };
                    m.trading.try_set_tp_sl(&position, &tp, &sl).is_ok()
                }
                _ => m.trading.try_execute_tp_sl(&position).is_ok(),
            };
            succeeded[call] += ok as u32;

            check_funds(&env, &m, positions, orders, (seed, step));
        }
    }

    // Without this the test could pass while every call is being refused.
    assert!(
        succeeded.iter().all(|&count| count >= 5),
        "successful calls: {succeeded:?}"
    );
}

// Changes (D-21).

fn pending_change(m: &Market<'_>, id: u64) -> Option<PendingChange> {
    let env = &m.trading.env;
    env.as_contract(&m.trading.address, || {
        env.storage().persistent().get(&Key::Change(id))
    })
}

fn upgrade(env: &Env) -> Change {
    Change::Upgrade(BytesN::from_array(env, &[1; 32]))
}

#[test]
fn propose_stores_the_change_and_publishes_it() {
    let env = Env::default();
    let m = market(&env);

    let id = m.trading.propose(&upgrade(&env));

    assert_eq!(id, 1);
    assert_eq!(env.auths()[0].0, m.admin);
    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [ChangeProposed {
            id: 1,
            change: upgrade(&env),
            eta: NOW + 300,
        }
        .to_xdr(&env, &m.trading.address)]
    );
    assert_eq!(
        pending_change(&m, 1),
        Some(PendingChange {
            change: upgrade(&env),
            eta: NOW + 300,
        })
    );
}

#[test]
fn several_changes_can_be_pending_at_once() {
    let env = Env::default();
    let m = market(&env);

    let first = m.trading.propose(&upgrade(&env));
    env.ledger().set_timestamp(NOW + 100);
    let second = m.trading.propose(&Change::SideCap(5_000 * UNIT));

    assert_eq!((first, second), (1, 2));
    assert_eq!(pending_change(&m, 1).unwrap().eta, NOW + 300);
    assert_eq!(
        pending_change(&m, 2),
        Some(PendingChange {
            change: Change::SideCap(5_000 * UNIT),
            eta: NOW + 400,
        })
    );
}

#[test]
fn propose_refuses_a_side_cap_that_is_not_positive() {
    let env = Env::default();
    let m = market(&env);

    for cap in [0, -1] {
        assert_eq!(
            m.trading.try_propose(&Change::SideCap(cap)),
            Err(Ok(Error::InvalidAmount))
        );
    }
    assert_eq!(pending_change(&m, 1), None);
}

#[test]
fn propose_requires_the_admin_signature() {
    let env = Env::default();
    let m = market(&env);
    env.set_auths(&[]);

    assert!(m.trading.try_propose(&upgrade(&env)).is_err());
    assert_eq!(pending_change(&m, 1), None);
}

fn config_of(m: &Market<'_>) -> Config {
    let env = &m.trading.env;
    env.as_contract(&m.trading.address, || {
        env.storage().instance().get(&Key::Config).unwrap()
    })
}

/// Proposes `change` and executes it as soon as the delay is over.
fn apply(m: &Market<'_>, change: Change) {
    let env = &m.trading.env;
    let id = m.trading.propose(&change);
    env.ledger().set_timestamp(env.ledger().timestamp() + 300);
    m.trading.execute_propose(&id);
}

#[test]
fn execute_waits_for_the_delay_and_applies_only_once() {
    let env = Env::default();
    let m = market(&env);
    let id = m.trading.propose(&Change::SideCap(5_000 * UNIT));

    env.ledger().set_timestamp(NOW + 299);
    assert_eq!(
        m.trading.try_execute_propose(&id),
        Err(Ok(Error::Timelocked))
    );
    assert_eq!(config_of(&m).side_cap, 100_000 * UNIT);

    env.ledger().set_timestamp(NOW + 300);
    m.trading.execute_propose(&id);

    assert_eq!(env.auths()[0].0, m.admin);
    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [ChangeExecuted { id }.to_xdr(&env, &m.trading.address)]
    );
    assert_eq!(config_of(&m).side_cap, 5_000 * UNIT);
    assert_eq!(pending_change(&m, id), None);
    assert_eq!(
        m.trading.try_execute_propose(&id),
        Err(Ok(Error::NoPendingChange))
    );
}

#[test]
fn execute_changes_the_oracle() {
    let env = Env::default();
    let m = market(&env);
    let oracle = Address::generate(&env);

    apply(&m, Change::Oracle(oracle.clone()));

    assert_eq!(config_of(&m).oracle, oracle);
}

#[test]
fn execute_hands_over_to_the_new_admin() {
    let env = Env::default();
    let m = market(&env);
    let admin = Address::generate(&env);

    apply(&m, Change::Admin(admin.clone()));
    m.trading.propose(&Change::SideCap(UNIT));

    assert_eq!(env.auths()[0].0, admin);
}

#[test]
fn execute_requires_the_admin_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = m.trading.propose(&Change::SideCap(5_000 * UNIT));
    env.ledger().set_timestamp(NOW + 300);
    env.set_auths(&[]);

    assert!(m.trading.try_execute_propose(&id).is_err());
    assert_eq!(config_of(&m).side_cap, 100_000 * UNIT);
}

#[test]
fn cancel_removes_only_that_change() {
    let env = Env::default();
    let m = market(&env);
    let first = m.trading.propose(&Change::SideCap(5_000 * UNIT));
    let second = m.trading.propose(&upgrade(&env));

    m.trading.cancel_propose(&first);

    assert_eq!(env.auths()[0].0, m.admin);
    assert_eq!(
        env.events().all().filter_by_contract(&m.trading.address),
        [ChangeCancelled { id: first }.to_xdr(&env, &m.trading.address)]
    );
    assert_eq!(pending_change(&m, first), None);
    assert!(pending_change(&m, second).is_some());

    env.ledger().set_timestamp(NOW + 300);
    assert_eq!(
        m.trading.try_execute_propose(&first),
        Err(Ok(Error::NoPendingChange))
    );
    assert_eq!(config_of(&m).side_cap, 100_000 * UNIT);
}

#[test]
fn cancel_refuses_an_unknown_id() {
    let env = Env::default();
    let m = market(&env);

    assert_eq!(
        m.trading.try_cancel_propose(&99),
        Err(Ok(Error::NoPendingChange))
    );
}

#[test]
fn cancel_requires_the_admin_signature() {
    let env = Env::default();
    let m = market(&env);
    let id = m.trading.propose(&Change::SideCap(5_000 * UNIT));
    env.set_auths(&[]);

    assert!(m.trading.try_cancel_propose(&id).is_err());
    assert!(pending_change(&m, id).is_some());
}

// The upgrade tests need real Wasm: run `stellar contract build` before `cargo test`.
const TRADING_WASM: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../target/wasm32v1-none/release/trading.wasm"
));
const VAULT_WASM: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../target/wasm32v1-none/release/vault.wasm"
));

fn upgrade_to(m: &Market<'_>, wasm: &[u8]) {
    let hash = m.trading.env.deployer().upload_contract_wasm(wasm);
    apply(m, Change::Upgrade(hash));
}

// The vault has none of the trading functions, so this shows the code really changed.
#[test]
fn upgrade_replaces_the_code() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);

    upgrade_to(&m, VAULT_WASM);

    assert!(m.trading.try_get_position(&id).is_err());
}

#[test]
fn stored_data_survives_an_upgrade() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    let order_id = m.trading.limit_order(
        &m.trader,
        &symbol_short!("XLM"),
        &Direction::Long,
        &(100 * UNIT),
        &10,
        &3_900_000,
    );
    let before = m.trading.get_position(&id);

    upgrade_to(&m, TRADING_WASM);

    assert_eq!(m.trading.get_position(&id), before);
    m.trading.cancel_limit(&order_id);
    m.trading.close_position(&id, &None);
    // 1_000 - 101 (position) - 101 (order) + 101 (refund) + 99 (close at the entry price)
    assert_eq!(m.token.balance(&m.trader), 998 * UNIT);
}

// Positions opened before the u64 ids sit under the old 32-byte key; `migrate_position` moves them.
#[test]
fn migrate_position_moves_an_old_record_to_the_u64_key() {
    let env = Env::default();
    let m = market(&env);
    let id = open(&m, Direction::Long);
    let before = m.trading.get_position(&id);
    let mut bytes = [0; 32];
    bytes[24..].copy_from_slice(&id.to_be_bytes());
    let old = LegacyKey::Position(BytesN::from_array(&env, &bytes));
    env.as_contract(&m.trading.address, || {
        let storage = env.storage().persistent();
        let record: PositionRecord = storage.get(&Key::Position(id)).unwrap();
        storage.set(&old, &record);
        storage.remove(&Key::Position(id));
    });
    assert!(m.trading.try_get_position(&id).is_err());

    m.trading.migrate_position(&id);

    assert_eq!(m.trading.get_position(&id), before);
    assert!(!env.as_contract(&m.trading.address, || env.storage().persistent().has(&old)));
    assert!(m.trading.try_migrate_position(&id).is_err());
    m.trading.close_position(&id, &None);
}

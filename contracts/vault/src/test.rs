use super::*;
use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _, Events as _},
    token::{StellarAssetClient, TokenClient},
    Address, Env, Event as _,
};

// 30 days at one ledger every 5 seconds.
const THIRTY_DAYS: u32 = 30 * 17_280;

fn instance_ttl(env: &Env, vault: &VaultClient<'_>) -> u32 {
    env.as_contract(&vault.address, || env.storage().instance().get_ttl())
}

#[test]
fn balances_extends_instance_ttl() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);
    assert!(instance_ttl(&env, &vault) < THIRTY_DAYS);

    vault.balances();

    assert_eq!(instance_ttl(&env, &vault), THIRTY_DAYS);
}

#[test]
fn balances_needs_no_auth() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);

    env.set_auths(&[]);

    assert_eq!(vault.balances(), (0, 0));
}

#[test]
fn admin_call_extends_instance_ttl() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);

    vault.set_trading(&Address::generate(&env));

    assert_eq!(instance_ttl(&env, &vault), THIRTY_DAYS);
}

fn setup(env: &Env) -> (VaultClient<'_>, Address, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(env))
        .address();
    let id = env.register(Vault, (admin.clone(), token.clone()));
    (VaultClient::new(env, &id), admin, token)
}

#[test]
fn deposit_moves_tokens_into_vault() {
    let env = Env::default();
    let (vault, admin, token) = setup(&env);
    StellarAssetClient::new(&env, &token).mint(&admin, &1_000);

    vault.deposit(&400);

    assert_eq!(vault.balances(), (400, 0));
    assert_eq!(TokenClient::new(&env, &token).balance(&admin), 600);
}

#[test]
fn deposit_rejects_non_positive_amount() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);

    assert_eq!(vault.try_deposit(&0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(vault.try_deposit(&-1), Err(Ok(Error::InvalidAmount)));
}

#[test]
fn deposit_requires_admin_auth() {
    let env = Env::default();
    let (vault, admin, token) = setup(&env);
    StellarAssetClient::new(&env, &token).mint(&admin, &1_000);

    // Drop the mocked signatures: from here on nobody has signed anything.
    env.set_auths(&[]);

    assert!(vault.try_deposit(&400).is_err());
    assert_eq!(vault.balances(), (0, 0));
}

/// A vault holding 400 tokens, all deposited by the admin.
fn funded(env: &Env) -> (VaultClient<'_>, Address, Address) {
    let (vault, admin, token) = setup(env);
    StellarAssetClient::new(env, &token).mint(&admin, &400);
    vault.deposit(&400);
    (vault, admin, token)
}

/// A funded vault whose `trading` contract has been named.
fn with_trading(env: &Env) -> (VaultClient<'_>, Address, Address) {
    let (vault, _, token) = funded(env);
    let trading = Address::generate(env);
    vault.set_trading(&trading);
    (vault, trading, token)
}

#[test]
fn withdraw_moves_tokens_to_admin() {
    let env = Env::default();
    let (vault, admin, token) = funded(&env);

    vault.withdraw(&150);

    assert_eq!(vault.balances(), (250, 0));
    assert_eq!(TokenClient::new(&env, &token).balance(&admin), 150);
}

// The token emits its own transfer event, so keep only the vault's events.
#[test]
fn deposit_publishes_event() {
    let env = Env::default();
    let (vault, admin, token) = setup(&env);
    StellarAssetClient::new(&env, &token).mint(&admin, &1_000);

    vault.deposit(&400);

    assert_eq!(
        env.events().all().filter_by_contract(&vault.address),
        [Deposited { amount: 400 }.to_xdr(&env, &vault.address)]
    );
}

#[test]
fn withdraw_publishes_event() {
    let env = Env::default();
    let (vault, _, _) = funded(&env);

    vault.withdraw(&150);

    assert_eq!(
        env.events().all().filter_by_contract(&vault.address),
        [Withdrawn { amount: 150 }.to_xdr(&env, &vault.address)]
    );
}

#[test]
fn withdraw_cannot_exceed_free_funds() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    vault.reserve(&300);

    assert_eq!(
        vault.try_withdraw(&101),
        Err(Ok(Error::InsufficientLiquidity))
    );

    vault.withdraw(&100);

    assert_eq!(vault.balances(), (300, 300));
}

#[test]
fn withdraw_rejects_non_positive_amount() {
    let env = Env::default();
    let (vault, _, _) = funded(&env);

    assert_eq!(vault.try_withdraw(&0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(vault.try_withdraw(&-1), Err(Ok(Error::InvalidAmount)));
}

#[test]
fn withdraw_requires_admin_auth() {
    let env = Env::default();
    let (vault, _, _) = funded(&env);

    env.set_auths(&[]);

    assert!(vault.try_withdraw(&400).is_err());
    assert_eq!(vault.balances(), (400, 0));
}

#[test]
fn reserve_sets_funds_aside() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);

    vault.reserve(&100);
    vault.reserve(&200);

    // No tokens move: capital stays, only `reserved` grows.
    assert_eq!(vault.balances(), (400, 300));
}

#[test]
fn reserve_requires_trading_auth() {
    let env = Env::default();
    let (vault, trading, _) = with_trading(&env);

    vault.reserve(&100);
    assert!(env.auths().iter().any(|(signer, _)| *signer == trading));

    env.set_auths(&[]);
    assert!(vault.try_reserve(&100).is_err());
    assert_eq!(vault.balances(), (400, 100));
}

#[test]
fn reserve_before_set_trading_fails() {
    let env = Env::default();
    let (vault, _, _) = funded(&env);

    assert_eq!(vault.try_reserve(&100), Err(Ok(Error::TradingNotSet)));
}

#[test]
fn reserve_rejects_non_positive_amount() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);

    assert_eq!(vault.try_reserve(&0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(vault.try_reserve(&-1), Err(Ok(Error::InvalidAmount)));
}

#[test]
fn reserve_cannot_exceed_free_funds() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    vault.reserve(&300);

    assert_eq!(
        vault.try_reserve(&101),
        Err(Ok(Error::InsufficientLiquidity))
    );

    vault.reserve(&100);
    assert_eq!(vault.balances(), (400, 400));
}

#[test]
fn reserve_publishes_event() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);

    vault.reserve(&100);

    assert_eq!(
        env.events().all().filter_by_contract(&vault.address),
        [Reserved { amount: 100 }.to_xdr(&env, &vault.address)]
    );
}

#[test]
fn settle_releases_reserve_and_pays_profit() {
    let env = Env::default();
    let (vault, _, token) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    vault.settle(&trader, &300, &50);

    assert_eq!(vault.balances(), (350, 0));
    assert_eq!(TokenClient::new(&env, &token).balance(&trader), 50);
}

#[test]
fn settle_with_zero_pay_only_releases() {
    let env = Env::default();
    let (vault, _, token) = with_trading(&env);
    vault.reserve(&300);

    vault.settle(&Address::generate(&env), &100, &0);

    // Read events first: they only cover the last contract call.
    assert!(env
        .events()
        .all()
        .filter_by_contract(&token)
        .events()
        .is_empty());
    assert_eq!(vault.balances(), (400, 200));
}

#[test]
fn settle_requires_trading_auth() {
    let env = Env::default();
    let (vault, trading, _) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    vault.settle(&trader, &100, &0);
    assert!(env.auths().iter().any(|(signer, _)| *signer == trading));

    env.set_auths(&[]);
    assert!(vault.try_settle(&trader, &100, &0).is_err());
    assert_eq!(vault.balances(), (400, 200));
}

#[test]
fn settle_before_set_trading_fails() {
    let env = Env::default();
    let (vault, _, _) = funded(&env);

    assert_eq!(
        vault.try_settle(&Address::generate(&env), &100, &0),
        Err(Ok(Error::TradingNotSet))
    );
}

#[test]
fn settle_rejects_invalid_amounts() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    for (reserved_amount, pay) in [(0, 0), (-1, 0), (100, -1)] {
        assert_eq!(
            vault.try_settle(&trader, &reserved_amount, &pay),
            Err(Ok(Error::InvalidAmount))
        );
    }
    assert_eq!(vault.balances(), (400, 300));
}

#[test]
fn settle_cannot_pay_more_than_it_releases() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    assert_eq!(
        vault.try_settle(&trader, &100, &101),
        Err(Ok(Error::PayExceedsReserved))
    );

    vault.settle(&trader, &100, &100);
    assert_eq!(vault.balances(), (300, 200));
}

#[test]
fn settle_cannot_release_more_than_reserved() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    assert_eq!(
        vault.try_settle(&trader, &301, &0),
        Err(Ok(Error::ReserveUnderflow))
    );
    assert_eq!(vault.balances(), (400, 300));
}

#[test]
fn settle_publishes_event() {
    let env = Env::default();
    let (vault, _, _) = with_trading(&env);
    let trader = Address::generate(&env);
    vault.reserve(&300);

    vault.settle(&trader, &300, &50);

    assert_eq!(
        env.events().all().filter_by_contract(&vault.address),
        [Settled {
            trader,
            reserved_amount: 300,
            pay: 50
        }
        .to_xdr(&env, &vault.address)]
    );
}

#[test]
fn get_trading_returns_the_address_once_set() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);
    let trading = Address::generate(&env);

    // The deploy script reads this without any signature.
    env.set_auths(&[]);
    assert_eq!(vault.get_trading(), None);

    env.mock_all_auths();
    vault.set_trading(&trading);

    env.set_auths(&[]);
    assert_eq!(vault.get_trading(), Some(trading));
}

#[test]
fn set_trading_twice_fails() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);

    vault.set_trading(&Address::generate(&env));

    assert_eq!(
        vault.try_set_trading(&Address::generate(&env)),
        Err(Ok(Error::AlreadySet))
    );
}

#[test]
fn set_trading_requires_admin_auth() {
    let env = Env::default();
    let (vault, admin, _) = setup(&env);

    vault.set_trading(&Address::generate(&env));

    assert!(env.auths().iter().any(|(signer, _)| *signer == admin));
}

#[test]
fn set_trading_publishes_event() {
    let env = Env::default();
    let (vault, _, _) = setup(&env);
    let trading = Address::generate(&env);

    vault.set_trading(&trading);

    assert_eq!(
        env.events().all(),
        [TradingSet { trading }.to_xdr(&env, &vault.address)]
    );
}

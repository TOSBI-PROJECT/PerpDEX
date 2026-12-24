use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _},
    Address, Env, Event as _,
};

fn setup(env: &Env) -> (VaultClient<'_>, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let token = Address::generate(env);
    let id = env.register(Vault, (admin.clone(), token));
    (VaultClient::new(env, &id), admin)
}

#[test]
fn set_trading_twice_fails() {
    let env = Env::default();
    let (vault, _) = setup(&env);

    vault.set_trading(&Address::generate(&env));

    assert_eq!(
        vault.try_set_trading(&Address::generate(&env)),
        Err(Ok(Error::AlreadySet))
    );
}

#[test]
fn set_trading_requires_admin_auth() {
    let env = Env::default();
    let (vault, admin) = setup(&env);

    vault.set_trading(&Address::generate(&env));

    assert!(env.auths().iter().any(|(signer, _)| *signer == admin));
}

#[test]
fn set_trading_publishes_event() {
    let env = Env::default();
    let (vault, _) = setup(&env);
    let trading = Address::generate(&env);

    vault.set_trading(&trading);

    assert_eq!(
        env.events().all(),
        [TradingSet { trading }.to_xdr(&env, &vault.address)]
    );
}

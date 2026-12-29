#!/usr/bin/env bash
# Testnet setup. Usage: scripts/deploy.sh
# Accounts and trustline, build and deploy, set_trading, fund the vault with 600,000 tUSDC.
set -euo pipefail

NET=testnet
# tosbi's test token and its existing asset contract (D-9)
ISSUER=GDOVFRRYEBASHQ5CU6WL37NJXV7TE2LREGQLN7RMEIIA2R3K7DUAZJNB
ASSET="tUSDC:$ISSUER"
ISSUER_KEY=tosbi-demo-issuer
TARGET=$((600000 * 10000000)) # 7 decimals

cd "$(dirname "$0")/.."
# Contract ids and secret keys, gitignored. Copy it by hand to a new machine.
VARS=.dev.vars
var() {
  [[ -f $VARS ]] || return 0
  sed -n "s/^$1=//p" "$VARS" | tr -d '\r'
}

# restore missing keys; a key that differs from the file must not be overwritten
for pair in perpdex-admin:ADMIN_SECRET perpdex-keeper:KEEPER_SECRET "$ISSUER_KEY:FAUCET_SECRET"; do
  name=${pair%:*}
  secret=$(var "${pair#*:}")
  [[ -n "$secret" ]] || continue
  if ! stellar keys address "$name" >/dev/null 2>&1; then
    printf '%s\n' "$secret" | stellar keys add "$name" --secret-key
  elif [[ "$(stellar keys secret "$name")" != "$secret" ]]; then
    echo "key $name differs from $VARS; fix one of them" >&2
    exit 1
  fi
done
# never generate a new admin for contracts that already have one
if [[ -n "$(var VAULT_ID)" ]] && ! stellar keys address perpdex-admin >/dev/null 2>&1; then
  echo "$VARS has contracts but no ADMIN_SECRET" >&2
  exit 1
fi

if [[ "$(stellar keys address "$ISSUER_KEY" 2>/dev/null)" != "$ISSUER" ]]; then
  echo "Import the issuer key first: stellar keys add $ISSUER_KEY --secret-key" >&2
  exit 1
fi

for name in admin keeper; do
  stellar keys address "perpdex-$name" >/dev/null 2>&1 || stellar keys generate "perpdex-$name"
  stellar keys fund "perpdex-$name" --network "$NET"
done

ADMIN=$(stellar keys address perpdex-admin)
TOKEN=$(stellar contract id asset --asset "$ASSET" --network "$NET")

# safe to repeat
stellar tx new change-trust --source-account perpdex-admin --line "$ASSET" --network "$NET"

balance() {
  stellar contract invoke --id "$TOKEN" --source-account perpdex-admin --network "$NET" \
    --send=no -- balance --id "$1" | tr -d '"'
}

echo "admin   $ADMIN"
echo "keeper  $(stellar keys address perpdex-keeper)"
echo "token   $TOKEN ($ASSET)"

# Task 3.1: build and deploy. A known contract is kept, so a rerun does not redeploy. To
# deploy new code, remove its line in .dev.vars and its alias
# (`stellar contract alias rm <name> --network testnet`).
ORACLE=CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63 # Reflector testnet
SIDE_CAP=$((100000 * 10000000))
WASM=target/wasm32v1-none/release
stellar contract build

id_of() {
  stellar contract alias show "$1" --network "$NET" 2>/dev/null
}

# usage: deploy <name> <constructor args...>
deploy() {
  local name=$1
  shift
  id_of "$name" >/dev/null && return
  stellar contract deploy --wasm "$WASM/$name.wasm" --alias "$name" \
    --source-account perpdex-admin --network "$NET" -- "$@"
}

for pair in vault:VAULT_ID trading:TRADING_ID; do
  id=$(var "${pair#*:}")
  [[ -z "$id" ]] || stellar contract alias add "${pair%:*}" --id "$id" --network "$NET" --overwrite
done

deploy vault --admin "$ADMIN" --token "$TOKEN"
VAULT=$(id_of vault)
deploy trading --admin "$ADMIN" --token "$TOKEN" --vault "$VAULT" \
  --oracle "$ORACLE" --side_cap "$SIDE_CAP"
TRADING=$(id_of trading)
echo "vault   $VAULT"
echo "trading $TRADING"

# read the secrets first, so a failure does not leave a half-written file
ADMIN_SECRET=$(stellar keys secret perpdex-admin)
KEEPER_SECRET=$(stellar keys secret perpdex-keeper)
FAUCET_SECRET=$(stellar keys secret "$ISSUER_KEY")
# set by hand (D-17); the rewrite below must not drop them
START_LEDGER=$(var START_LEDGER)
RPC_URL=$(var RPC_URL)
RPC_URL=${RPC_URL:-https://soroban-testnet.stellar.org}
DATABASE_URL=$(var DATABASE_URL)
cat >"$VARS" <<EOF
VAULT_ID=$VAULT
TRADING_ID=$TRADING
ORACLE_ID=$ORACLE
ADMIN_SECRET=$ADMIN_SECRET
KEEPER_SECRET=$KEEPER_SECRET
FAUCET_SECRET=$FAUCET_SECRET
START_LEDGER=$START_LEDGER
RPC_URL=$RPC_URL
DATABASE_URL=$DATABASE_URL
EOF
echo "wrote $VARS"

# prints the address, or null before set_trading
trading_of_vault() {
  stellar contract invoke --id "$VAULT" --source-account perpdex-admin --network "$NET" \
    --send=no -- get_trading | tr -d '"'
}

# set_trading works only once
if [[ "$(trading_of_vault)" == null ]]; then
  stellar contract invoke --id "$VAULT" --source-account perpdex-admin --network "$NET" \
    -- set_trading --trading "$TRADING"
fi
SET=$(trading_of_vault)
echo "vault's trading $SET"
# a wrong address here makes every open fail with InsufficientLiquidity
[[ "$SET" == "$TRADING" ]] || { echo "vault points to another trading contract" >&2; exit 1; }

# only an empty vault is funded, so a rerun never mints again
if (($(balance "$VAULT") == 0)); then
  HELD=$(balance "$ADMIN")
  if ((HELD < TARGET)); then
    stellar tx new payment --source-account "$ISSUER_KEY" --destination "$ADMIN" \
      --asset "$ASSET" --amount $((TARGET - HELD)) --network "$NET"
  fi
  stellar contract invoke --id "$VAULT" --source-account perpdex-admin --network "$NET" \
    -- deposit --amount "$TARGET"
fi
echo "vault balance $(balance "$VAULT")"

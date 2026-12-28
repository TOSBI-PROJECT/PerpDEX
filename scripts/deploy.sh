#!/usr/bin/env bash
# Testnet setup. Usage: scripts/deploy.sh
# Task 3.0: admin and keeper accounts, 600,000 tUSDC for the admin.
set -euo pipefail

NET=testnet
# tosbi's test token and its existing asset contract (D-9)
ISSUER=GDOVFRRYEBASHQ5CU6WL37NJXV7TE2LREGQLN7RMEIIA2R3K7DUAZJNB
ASSET="tUSDC:$ISSUER"
ISSUER_KEY=tosbi-demo-issuer
TARGET=$((600000 * 10000000)) # 7 decimals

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
    --send=no -- balance --id "$ADMIN" | tr -d '"'
}

# shortcut: tops up to TARGET, so a rerun after the vault deposit mints again; guard it in task 3.1
HELD=$(balance)
if ((HELD < TARGET)); then
  stellar tx new payment --source-account "$ISSUER_KEY" --destination "$ADMIN" \
    --asset "$ASSET" --amount $((TARGET - HELD)) --network "$NET"
fi

HELD=$(balance)
echo "admin   $ADMIN"
echo "keeper  $(stellar keys address perpdex-keeper)"
echo "token   $TOKEN ($ASSET)"
echo "balance $HELD"
((HELD >= TARGET)) || { echo "admin holds less than 600,000 tUSDC" >&2; exit 1; }

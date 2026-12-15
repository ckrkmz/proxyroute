#!/usr/bin/env bash
# Use an empty home and database; this suite does not need provider credentials.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -m 700 "$scratch/home" "$scratch/data"
cd "$root/tests"
env -i PATH="$PATH" HOME="$scratch/home" DATA_DIR="$scratch/data" \
  ./node_modules/.bin/vitest run unit/{gateway-key-rotation,cli-tools-api-key-resolution,budget-reservations,managed-install-update,releaseUpdate,usage-api-key-attribution,security-audit,key-policy,dashboard-guard,db-migration-chain,key-access-migration,key-access,key-access-handlers,db-concurrent,request-details-redaction,log-retention,disk-space,trusted-proxies,default-password,driver-sqljs-policy,custom-server-peer-headers,local-request-peer-trust-3294,standalone-assets}.test.js
bash "$root/scripts/ops/test-update.sh"

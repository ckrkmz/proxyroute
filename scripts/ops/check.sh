#!/usr/bin/env bash
# Use an empty home and database; this suite does not need provider credentials.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -m 700 "$scratch/home" "$scratch/data"
cd "$root/tests"
pricing_tests=(
  unit/{catalog-pricing,litellm-pricing,tariff-history,usage-measurement,usage-analytics,reprice-usage,model-discovery,upgrade-handoff}.test.js
  unit/{model-catalog-sync,pricing-sync,usage-pricing,pending-usage,model-catalog-scope,model-catalog-parity,pricing-management}.test.js
  unit/pricing-dashboard.test.js
  unit/{media-usage-pricing,embedding-usage-persistence,codex-image-usage-persistence,cloudflare-systemone,nace-systemone-provider}.test.js
  unit/inference-{json-usage,correlation,health}.test.js
)
for test_file in "${pricing_tests[@]}"; do
  if [[ ! -f "$test_file" ]]; then
    printf 'Missing required test %s\n' "$test_file" >&2
    exit 1
  fi
done
env -i PATH="$PATH" HOME="$scratch/home" DATA_DIR="$scratch/data" \
  ./node_modules/.bin/vitest run \
    "${pricing_tests[@]}" \
    unit/headroom*.test.js \
    unit/{route-matrix,security-g2-model-discovery}.test.js \
    unit/{credential-broker-isolation-116,ollama-local-embeddings,ollama-local-tts,ollama-systemone,search-ssrf-guard}.test.js \
    unit/{security-center,dashboard-session-policy-116,log-privacy-116,log-scrub-116,management-request-validation,management-routes,outbound-url-policy}.test.js \
    unit/{agent-skills,api-key-detail,api-key-visibility-guidance,oidc-ssrf-guard,provider-probe-ssrf,security-g3-provider-urls,security-g5-proxy-tls,security-g5-relay-proxy,ssrf-guard-hardening}.test.js \
    unit/{codeql-hardening,cowork-mcp-ssrf-guard,ssrf-followups,ssrf-dns-rebinding,hermes-profiles,hermes-yaml,security-g3-relays,minimax-code-usage}.test.js \
    unit/{gateway-key-rotation,cli-tools-api-key-resolution,budget-reservations,budget-inference-routes,managed-install-update,releaseUpdate,usage-api-key-attribution,security-audit,key-policy,dashboard-guard,db-migration-chain,key-access-migration,key-access,key-access-handlers,db-concurrent,request-details-redaction,log-retention,disk-space,trusted-proxies,default-password,driver-sqljs-policy,custom-server-peer-headers,local-request-peer-trust-3294,standalone-assets}.test.js \
    unit/{reset-claims,reset-credit-auto-use,combo-capabilities,combo-autoswitch,combo-smart-router,combo-empty-failover,combo-fusion,combo-routing,combo-request-scoped-fallback,account-fallback-4xx,model-routing,live-routes,lazy-runtime-esm-entry}.test.js \
    unit/{audit-trail,data-files,backup-retention,encrypted-providers,encrypted-gateway-keys,log-privacy,provider-connection-response-secrets,key-connections,dashboard-rbac,security-g1,security-g1-settings,security-g5-metadata,public-request-limits,admin-totp,cli-connect,notifications,credential-broker,token-refresh-generic}.test.js \
    unit/{openai-to-claude,claude-opus-5-5,claude-sonnet-5-5,github-claude-5-5-thinking}.test.js translator/bugs-*.test.js \
    translator/{coverage-all-models,format-roundtrip,golden-request}.test.js
python3 -I "$root/scripts/ops/build-installer.py" "$scratch/proxyroute-install.pyz" --check
python3 -I "$root/scripts/ops/test-install.py"
python3 -I "$root/scripts/ops/test-backup.py"
python3 -I "$root/scripts/ops/test-deployment-hardening.py"
python3 -I "$root/scripts/ops/test-nginx-migration.py"
bash "$root/scripts/ops/test-update.sh"
bash "$root/scripts/ops/test-release-gate.sh"

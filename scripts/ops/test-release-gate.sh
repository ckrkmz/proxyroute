#!/usr/bin/env bash
# Exercise manual and automatic release prerequisites without GitHub credentials.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
export PATH="$tmp:$PATH" SHA=1234567890123456789012345678901234567890
cat > "$tmp/gh" <<'SH'
#!/usr/bin/env bash
set -eu
case "$2" in
  repos/test/repo/actions/workflows/check.yml/runs*)
    jq -n --arg sha "$RUN_SHA" --arg conclusion "$RUN_RESULT" '
      {workflow_runs:[{head_sha:$sha, head_repository:{full_name:"test/repo"},
      head_branch:"main", event:"push", id:1, run_attempt:2, status:"completed", conclusion:$conclusion}]}
      | .workflow_runs[0] += (env.RUN_PATCH // "{}" | fromjson)'
    ;;
  repos/test/repo/actions/runs/1/attempts/2/jobs\?per_page=100)
    jq -n --arg name "$JOB_NAME" --arg conclusion "$JOB_RESULT" --arg omit "${OMIT:-}" '
      {jobs:([{name:"gateway",conclusion:"success"},{name:$name,conclusion:$conclusion},
              {name:"systemd",conclusion:"success"},{name:"docker",conclusion:"success"}]
             | map(select(.name != $omit) + {status:"completed", head_sha:env.SHA,run_id:1,run_attempt:2}))}
      | .jobs[0] += (env.JOB_PATCH // "{}" | fromjson)
      | if env.DUPLICATE then .jobs += [.jobs[0]] else . end
      | .total_count = ((.jobs | length) + (env.EXTRA // "0" | tonumber))'
    exit "${API_EXIT:-0}"
    ;;
  *) exit 2 ;;
esac
SH
chmod 700 "$tmp/gh"
export RUN_SHA="$SHA" RUN_RESULT=success JOB_NAME=security JOB_RESULT=success
check() { bash "$here/require-checks.sh" test/repo "$SHA"; }
reject() {
  if check >/dev/null 2>&1; then
    echo "Incorrectly accepted $1" >&2
    exit 1
  fi
}
[[ "$(check)" == "1:2" ]]
RUN_SHA=0000000000000000000000000000000000000000 reject "stale SHA"
RUN_RESULT=failure reject "failed run"
RUN_PATCH='{"head_branch":"other"}' reject "other branch"
RUN_PATCH='{"head_repository":{"full_name":"fork/repo"}}' reject "fork"
RUN_PATCH='{"event":"pull_request"}' reject "wrong event"
RUN_PATCH='{"status":"in_progress"}' reject "unfinished rerun"
RUN_PATCH='{"id":"1"}' reject "invalid run id"
RUN_PATCH='{"run_attempt":null}' reject "missing attempt"
JOB_PATCH='{"head_sha":"other"}' reject "job for another commit"
JOB_PATCH='{"run_attempt":1}' reject "job from previous attempt"
JOB_PATCH='{"run_id":2}' reject "job from another run"
JOB_PATCH='{"status":"queued"}' reject "queued job"
DUPLICATE=1 reject "duplicate job"
EXTRA=1 reject "partial results"
API_EXIT=1 reject "API failure after partial response"
OMIT=gateway reject "missing gateway job"
JOB_NAME=other reject "missing security job"
OMIT=docker reject "missing Docker job"
OMIT=systemd reject "missing systemd job"
JOB_RESULT=skipped reject "skipped security job"
JOB_RESULT=failure reject "failed security job"
echo "ok   release checks must match the SHA and include all required jobs"

assets="$tmp/assets"
mkdir "$assets"
name=proxyroute-1.2.3.tgz
for asset in "$name" "$name.sha256" "$name.sha256.sig" proxyroute-install.pyz; do
  printf '%s' "$asset" > "$assets/$asset"
done
python3 -I - "$assets" "$SHA" > "$tmp/draft" <<'PY'
import hashlib, json, pathlib, sys
files = [{"name": p.name, "state": "uploaded", "digest": "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()}
         for p in pathlib.Path(sys.argv[1]).iterdir()]
print(json.dumps(dict(tag_name="v1.2.3", draft=True, prerelease=False, target_commitish=sys.argv[2], assets=files)))
PY
verify() { bash "$here/verify-draft.sh" 1.2.3 "$SHA" "$assets"; }
verify < "$tmp/draft"
for change in '.draft=false' '.tag_name="v1.2.4"' '.target_commitish="main"' \
              '.assets[0].state="new"' 'del(.assets[1])' '.assets += [.assets[0]]' \
              'del(.assets[0].digest)' '.assets[2].digest="sha256:stale"'; do
  jq "$change" "$tmp/draft" > "$tmp/changed"
  if verify < "$tmp/changed" 2>/dev/null; then
    echo "Incorrectly accepted draft mutation $change" >&2
    exit 1
  fi
done
echo "ok   draft must contain exactly the verified archive, checksum, signature and installer"

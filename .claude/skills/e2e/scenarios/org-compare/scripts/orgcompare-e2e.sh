#!/usr/bin/env bash
# Seeds two blank scratch orgs, then checks hardis:org:compare on what they really answer.
# Usage: SOURCE_ORG=<alias> TARGET_ORG=<alias> [STEPS="shared changes rules record"] bash orgcompare-e2e.sh
# See ../README.md. Never point it at an org that somebody uses: it deploys metadata there.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../../../.." && pwd)"
STEPS="${STEPS:-shared changes rules}"
: "${SOURCE_ORG:?Set SOURCE_ORG to the alias of the first blank scratch org}"
: "${TARGET_ORG:?Set TARGET_ORG to the alias of the second blank scratch org}"
SEEDS="${SEEDS:-${TMPDIR:-/tmp}/org-compare-seeds}"

has_step() { [[ " $STEPS " == *" $1 "* ]]; }
json() { node -e "let text='';process.stdin.on('data',(part)=>text+=part).on('end',()=>{const {result}=JSON.parse(text.slice(text.indexOf('{')));console.log(($1)??'')})"; }
run_script() { (cd "$ROOT" && node --import tsx/esm "$HERE/$1" "${@:2}"); }

namespace_of() {
  sf data query --target-org "$1" --query "SELECT NamespacePrefix, IsSandbox FROM Organization" --json | json "result.records[0].IsSandbox ? result.records[0].NamespacePrefix : 'not-a-test-org'"
}

# deploy <project> <alias>: one deployment at a time per org, looked at every 2 minutes
deploy() {
  local job status
  cd "$SEEDS/$1"
  job="$(sf project deploy start --async --source-dir force-app --target-org "$2" --ignore-conflicts --json | json 'result.id')"
  echo "[$1 -> $2] deployment $job"
  while true; do
    sleep 120
    status="$(sf project deploy report --target-org "$2" --job-id "$job" --json | json 'result.status' || true)"
    echo "[$1 -> $2] $status"
    case "$status" in
      Succeeded) return 0 ;;
      Failed | Canceled | SucceededPartial)
        sf project deploy report --target-org "$2" --job-id "$job" || true
        echo "[FAIL] $1 was not deployed to $2"
        return 1
        ;;
    esac
  done
}

# deploy_both <project for the source> <project for the target>
deploy_both() {
  deploy "$1" "$SOURCE_ORG" &
  local first=$!
  deploy "$2" "$TARGET_ORG" &
  local second=$!
  wait "$first"
  wait "$second"
}

SOURCE_NAMESPACE="$(namespace_of "$SOURCE_ORG")"
TARGET_NAMESPACE="$(namespace_of "$TARGET_ORG")"
if [[ "$SOURCE_NAMESPACE $TARGET_NAMESPACE" == *not-a-test-org* ]]; then
  echo "[FAIL] One of the orgs is neither a scratch org nor a sandbox: nothing was done"
  exit 1
fi
run_script write-seeds.ts "$SEEDS" "$SOURCE_NAMESPACE" "$TARGET_NAMESPACE"

if has_step shared; then deploy_both shared shared; fi
if has_step changes; then deploy_both source target; fi
if has_step rules; then run_script check-rules.ts "$SOURCE_ORG" "$TARGET_ORG"; fi
if has_step record; then run_script record.ts "$SOURCE_ORG" "$TARGET_ORG"; fi

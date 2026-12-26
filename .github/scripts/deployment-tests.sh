#!/usr/bin/env bash
# Run at most two disposable projects at once. Every failure must block release.
set -euo pipefail

if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
  printf '### 部署演练（并行项分别计时）\n\n| 演练 | 耗时 |\n|---|---:|\n' >> "$GITHUB_STEP_SUMMARY"
fi

suite() {
  local start=$SECONDS
  echo "Starting $1"
  node "tests/e2e/$1.mjs" "${@:2}"
  local elapsed=$((SECONDS - start))
  echo "PASS $1 (${elapsed}s)"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '| %s | %ss |\n' "$1" "$elapsed" >> "$GITHUB_STEP_SUMMARY"
  fi
}

sequence() {
  local name
  for name in "$@"; do
    suite "$name"
  done
}

join_pair() {
  local result=0
  wait "$1" || result=1
  wait "$2" || result=1
  return "$result"
}

case "${1:-}" in
  ui)
    suite nas-compose
    ;;
  editor|full)
    # restored-draft reuses a specific loopback port across a restart.
    # postgres-init does not bind a host port.
    suite restored-draft &
    draft=$!
    if [[ $1 == full ]]; then
      suite postgres-init "$THINKFLOW_POSTGRES_IMAGE" &
      join_pair "$draft" "$!"
      # Keep the NAS drill off the longer queue. The real timer adds
      # about a minute, during which the other queue can finish its work.
      backups=(backup-compose)
      recovery=(nas-permissions restore-compose backup-concurrency)
      if [[ ${E2E_BACKUP_TRIGGER:-timer} == cli ]]; then
        backups+=(nas-compose)
      else
        recovery+=(nas-compose)
      fi
      sequence "${backups[@]}" &
      backup=$!
      sequence "${recovery[@]}" &
      join_pair "$backup" "$!"
    else
      wait "$draft"
      suite restore-compose &
      restore=$!
      suite nas-compose &
      join_pair "$restore" "$!"
    fi
    ;;
  *)
    echo "Unknown deployment test tier" >&2
    exit 2
    ;;
esac

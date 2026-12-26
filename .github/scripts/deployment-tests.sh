#!/usr/bin/env bash
# Run at most two disposable projects at once. Every failure must block release.
set -euo pipefail

suite() {
  local start=$SECONDS
  echo "Starting $1"
  node "tests/e2e/$1.mjs" "${@:2}"
  echo "PASS $1 ($((SECONDS - start))s)"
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

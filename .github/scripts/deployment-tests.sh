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
    if [[ $name == postgres-init ]]; then
      suite "$name" "$THINKFLOW_POSTGRES_IMAGE"
    else
      suite "$name"
    fi
  done
}

join_pair() {
  local result=0
  wait "$1" || result=1
  wait "$2" || result=1
  return "$result"
}

# Start the longest waits first. Each queue advances independently, including
# across the restored-draft cutover, which uses its own loopback port range.
case "${1:-}" in
  ui)
    suite nas-compose
    exit 0
    ;;
  editor)
    first=(restored-draft)
    second=(nas-compose restore-compose)
    ;;
  full)
    if [[ ${E2E_WAIT_RETENTION:-0} == 1 ]]; then
      # The weekly/manual run waits for both real minute timers.
      first=(backup-compose restored-draft nas-permissions)
      second=(nas-compose postgres-init restore-compose backup-concurrency)
    elif [[ ${E2E_BACKUP_TRIGGER:-timer} == cli ]]; then
      first=(backup-compose postgres-init nas-permissions backup-concurrency)
      second=(restored-draft nas-compose restore-compose)
    else
      first=(backup-compose restore-compose)
      second=(postgres-init restored-draft nas-compose nas-permissions backup-concurrency)
    fi
    ;;
  *)
    echo "Unknown deployment test tier" >&2
    exit 2
    ;;
esac

sequence "${first[@]}" &
first_pid=$!
sequence "${second[@]}" &
join_pair "$first_pid" "$!"

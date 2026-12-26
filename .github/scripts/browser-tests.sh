#!/usr/bin/env bash
# One image load, two concurrent smoke projects with separate users, ports and data.
set -euo pipefail
: "${RUNNER_TEMP:?}" "${CHROMIUM_PATH:?}"
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d "$RUNNER_TEMP/browser.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
receipt="$RUNNER_TEMP/tested/amd64/tested.json"
cp "$receipt" "$work/input.json"
jq -e '.arch == "amd64" and (.digests | keys == ["app","collaboration","postgres"])
       and all(.digests[]; test("^sha256:[0-9a-f]{64}$"))' "$work/input.json" >/dev/null

images=("${1:?}" "${2:-localhost/thinkflow:postgres-18.7}" "${3:-localhost/thinkflow:collaboration}")
check_inputs() {
  docker image inspect --format '{{.Id}}' "${images[@]}"
}
before=$(check_inputs)

run_group() {
  local group=$1 after
  export THINKFLOW_SUITE=$group THINKFLOW_PASSED_SUITES="$work/$group.passed"
  export GITHUB_STEP_SUMMARY="$work/$group.md"
  python3 "$here/../../scripts/browser_suites.py" | tr ' ' '\n' > "$work/$group.expected"
  # Stream progress now, then print each project's complete log in its own group.
  "$here/smoke.sh" "${images[@]}" 2>&1 | tee "$work/$group.log" |
    awk -v tag="$group" '/^Starting / { print "[" tag "] " $0; fflush() }'
  diff -u "$work/$group.expected" "$THINKFLOW_PASSED_SUITES"
  cmp "$work/input.json" "$receipt"
  after=$(check_inputs)
  if [[ $after != "$before" ]]; then
    echo "Local image changed during $group" >&2
    exit 1
  fi
}

run_group core &
core=$!
run_group features &
features=$!
status=0
wait "$core" || status=1
wait "$features" || status=1
for group in core features; do
  echo "::group::Browser checks ($group)"
  if [[ -f $work/$group.log ]]; then cat "$work/$group.log"; fi
  echo '::endgroup::'
  if [[ -n ${GITHUB_STEP_SUMMARY:-} && -f $work/$group.md ]]; then
    cat "$work/$group.md" >> "$GITHUB_STEP_SUMMARY"
    echo >> "$GITHUB_STEP_SUMMARY"
  fi
done
if (( status )); then exit 1; fi
for group in core features; do
  mkdir "$RUNNER_TEMP/receipt-$group"
  cp "$work/input.json" "$RUNNER_TEMP/receipt-$group/tested.json"
done

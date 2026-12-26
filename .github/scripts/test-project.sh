#!/usr/bin/env bash
# Independent test processes share one runner. Wait for both, including on failure.
set -euo pipefail

backend() {
  : "${TEST_DATABASE_URL:?}"
  # Reuse the production clients and their matching libpq, even on
  # runners that have an older PostgreSQL client installation.
  client="$RUNNER_TEMP/pg-client"
  docker build --target pgclient --output "type=local,dest=$client" .
  for tool in pg_dump pg_restore; do
    # The backup subprocess gets a restricted environment.
    printf '#!/bin/sh\nexport LD_LIBRARY_PATH="%s/lib"\nexec "%s/bin/%s" "$@"\n' \
      "$client" "$client" "$tool" > "$client/$tool"
    chmod +x "$client/$tool"
    "$client/$tool" --version | grep -F '(PostgreSQL) 18.7 '
  done
  export PATH="$client:$PATH"
  go mod verify
  go vet ./...
  go test -count=1 ./...
}

frontend() {
  npm ci --prefer-offline --no-audit --no-fund
  npm ci --prefix collaboration --prefer-offline --no-audit --no-fund
  npm test --prefix collaboration
  npm test
  if [[ $TIER != unit ]]; then
    npm run build
    CHROMIUM_PATH=$(command -v google-chrome)
    export CHROMIUM_PATH
    node tests/e2e/backup-ui.mjs
    node tests/e2e/editor-input.mjs
    node tests/e2e/writing-tools.mjs
    node tests/e2e/shell.mjs
  fi
}

case "$BACKEND" in
  false) frontend ;;
  true)
    backend &
    go_pid=$!
    frontend &
    web_pid=$!
    status=0
    wait "$go_pid" || status=1
    wait "$web_pid" || status=1
    exit "$status"
    ;;
  *) echo 'Invalid backend test selection' >&2; exit 1 ;;
esac

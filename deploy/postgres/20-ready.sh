#!/usr/bin/env bash
set -euo pipefail

# This runs only after 10-application.sql commits. Never persist a password here.
printf '%s\n%s\n' "$DB_NAME" "$DB_USER" > "$PGDATA/.thinkflow-ready.tmp"
mv "$PGDATA/.thinkflow-ready.tmp" "$PGDATA/.thinkflow-ready"

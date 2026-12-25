#!/usr/bin/env bash
set -euo pipefail

# The official entrypoint reaches this file only after 10-longdoc.sql commits.
cp /run/doc-auth/.thinkflow-init "$PGDATA/.thinkflow-ready.tmp"
mv "$PGDATA/.thinkflow-ready.tmp" "$PGDATA/.thinkflow-ready"

#!/usr/bin/env bash
set -euo pipefail

# The official entrypoint reaches this file only after 10-longdoc.sql commits.
cp /run/doc-auth/.jiance-init "$PGDATA/.jiance-ready.tmp"
mv "$PGDATA/.jiance-ready.tmp" "$PGDATA/.jiance-ready"

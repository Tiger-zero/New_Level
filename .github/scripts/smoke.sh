#!/usr/bin/env bash
# Start the locally loaded application image with a disposable PostgreSQL.
set -euo pipefail
if [[ $# -ne 1 ]]; then
  echo "Usage: $0 IMAGE" >&2
  exit 2
fi
export SMOKE_IMAGE="$1"
docker image inspect "$SMOKE_IMAGE" --format 'Testing {{.Id}} ({{.Os}}/{{.Architecture}})'
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
project="newlevel-smoke-$(openssl rand -hex 8)"
cat > "$work/compose.yaml" <<'YAML'
services:
  app:
    image: ${SMOKE_IMAGE:?}
    pull_policy: never
YAML
# The base Compose file supplies the production health checks, bootstrap and
# volume declarations. Isolate both volumes and published ports from other runs.
export HOST_PORT=0 BIND_IP=127.0.0.1 APP_ORIGIN=''
export PG_VOLUME=pgdata ASSET_VOLUME=assets BACKUP_VOLUME=backups
unset COMPOSE_PROFILES
compose=(docker compose --env-file /dev/null -p "$project" -f "$root/compose.yaml" -f "$work/compose.yaml")
cleanup() {
  local status=$?
  if (( status != 0 )); then "${compose[@]}" logs --tail=80 >&2 || true; fi
  "${compose[@]}" down --volumes --remove-orphans || status=1
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
"${compose[@]}" up --no-build --wait --wait-timeout 240 -d app
base="http://$("${compose[@]}" port app 8080)"
http=(curl --fail --silent --show-error --max-time 20)
"${http[@]}" "$base/api/health" | jq -e '.status == "ok"' >/dev/null
"${http[@]}" "$base/" -o "$work/index.html"
grep -Fq '<div id="root">' "$work/index.html"
script=$(sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p' "$work/index.html" | head -n1)
[[ -n "$script" ]]
"${http[@]}" "$base$script" -o "$work/client.js"
[[ -s "$work/client.js" ]]
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | "${compose[@]}" exec -T app node server/cli.mjs init smoke
printf '{"username":"smoke","password":"%s"}' "$password" |
  "${http[@]}" -c "$work/cookie" -H 'Content-Type: application/json' --data-binary @- "$base/api/login" |
  jq -e '.username == "smoke"' >/dev/null
body='{"title":"镜像启动检查","doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"正文读写"}]}]}}'
page=$("${http[@]}" -b "$work/cookie" -H 'Content-Type: application/json' --data "$body" "$base/api/pages" | jq -er '.id')
"${http[@]}" -b "$work/cookie" "$base/api/pages/$page" |
  jq -e '.version == 1 and .doc.content[0].content[0].text == "正文读写"' >/dev/null
echo 'PASS PostgreSQL health, frontend JS, native password hashing, login, page creation and readback'

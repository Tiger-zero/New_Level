#!/usr/bin/env bash
# Start the locally loaded application image with a disposable PostgreSQL.
set -euo pipefail
if [[ $# -ne 1 ]]; then
  echo "Usage: $0 IMAGE" >&2
  exit 2
fi
docker image inspect "$1" --format 'Testing {{.Id}} ({{.Os}}/{{.Architecture}})'
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
project="newlevel-smoke-$(openssl rand -hex 8)"
# Use only the single NAS file in an empty directory, with isolated volumes and port.
sed -e "s#localhost/jiance:local#$1#" -e 's/"8923:8080"/"127.0.0.1:0:8080"/' \
  "$root/deploy/docker-compose.yml" > "$work/docker-compose.yml"
grep -Fq '"127.0.0.1:0:8080"' "$work/docker-compose.yml"
compose=(docker compose --env-file /dev/null -p "$project" -f "$work/docker-compose.yml")
cleanup() {
  local status=$?
  if (( status != 0 )); then
    "${compose[@]}" logs --tail=80 2>&1 | grep -v '简册首次初始化码' >&2 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans || status=1
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
"${compose[@]}" up --no-build --wait --wait-timeout 240 -d app
base="http://$("${compose[@]}" port app 8080)"
http=(curl --fail --silent --show-error --max-time 20)
"${http[@]}" "$base/api/health" | jq -e '.status == "ok"' >/dev/null
"${http[@]}" "$base/api/setup" | jq -e '.required == true' >/dev/null
"${http[@]}" "$base/" -o "$work/index.html"
grep -Fq '<div id="root">' "$work/index.html"
script=$(sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p' "$work/index.html" | head -n1)
[[ -n "$script" ]]
"${http[@]}" "$base$script" -o "$work/client.js"
[[ -s "$work/client.js" ]]
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | "${compose[@]}" exec -T app node server/cli.mjs init smoke
"${http[@]}" "$base/api/setup" | jq -e '.required == false' >/dev/null
printf '{"username":"smoke","password":"%s"}' "$password" |
  "${http[@]}" -c "$work/cookie" -H 'Content-Type: application/json' --data-binary @- "$base/api/login" |
  jq -e '.username == "smoke"' >/dev/null
body='{"title":"镜像启动检查","doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"正文读写"}]}]}}'
page=$("${http[@]}" -b "$work/cookie" -H 'Content-Type: application/json' --data "$body" "$base/api/pages" | jq -er '.id')
"${http[@]}" -b "$work/cookie" "$base/api/pages/$page" |
  jq -e '.version == 1 and .doc.content[0].content[0].text == "正文读写"' >/dev/null
backup=$("${http[@]}" -b "$work/cookie" -X POST "$base/api/backups" | jq -er '.id')
"${compose[@]}" exec -T app node server/backup.mjs verify "$backup"
echo 'PASS PostgreSQL health, frontend JS, native password hashing, login, page creation and readback'

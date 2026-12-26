#!/usr/bin/env bash
# Start the three locally loaded images with disposable data.
set -euo pipefail
if [[ $# -lt 1 || $# -gt 3 ]]; then
  echo "Usage: $0 IMAGE [POSTGRES_IMAGE [COLLABORATION_IMAGE]]" >&2
  exit 2
fi
database=${2:-localhost/thinkflow:postgres-18.7}
collaboration=${3:-localhost/thinkflow:collaboration}
root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ -n ${CHROMIUM_PATH:-} ]]; then
  # Local runs default to both projects. CI invokes one process per group.
  if [[ ! -v THINKFLOW_SUITE ]]; then
    THINKFLOW_SUITE=core bash "$0" "$@"
    THINKFLOW_SUITE=features bash "$0" "$@"
    exit 0
  fi
  selected=$(python3 "$root/scripts/browser_suites.py")
  read -r -a suites <<< "$selected"
elif [[ -v THINKFLOW_SUITE || -v THINKFLOW_BROWSER_SUITES ]]; then
  echo 'Browser tests require CHROMIUM_PATH' >&2
  exit 2
fi
docker image inspect "$1" "$database" "$collaboration" --format 'Testing {{.Id}} ({{.Os}}/{{.Architecture}})'
umask 077
work=$(mktemp -d)
unset PUID PGID
project="newlevel-smoke-$(openssl rand -hex 8)"
DB_PASSWORD="$(openssl rand -hex 24)@:/?#%"
POSTGRES_PASSWORD="$(openssl rand -hex 24)@:/#"
COLLAB_SECRET="$(openssl rand -hex 32)"
export DB_NAME=Smoke_notes DB_USER=smoke_writer DB_PASSWORD POSTGRES_PASSWORD COLLAB_SECRET
# Compose requires an explicit start_period with start_interval. Keep the
# images' original grace periods and change only how often startup is polled.
if [[ ${THINKFLOW_FAST_HEALTH:-} == 1 ]]; then
  app_period=$(docker image inspect "$1" --format '{{.Config.Healthcheck.StartPeriod}}')
  collab_period=$(docker image inspect "$collaboration" --format '{{.Config.Healthcheck.StartPeriod}}')
  export app_period collab_period
fi
# Exercise the public NAS file with the candidate images and an isolated port.
sed -e "s#tiger2896/new_level:latest#$1#" -e "s#tiger2896/new_level:postgres-18\.7#$database#" \
  -e "s#tiger2896/new_level:collaboration#$collaboration#" \
  -e 's/"8923:8080"/"127.0.0.1:0:8080"/' \
  "$root/compose.yaml" | awk '
    $1 == "DB_NAME:" || $1 == "DB_USER:" || $1 == "DB_PASSWORD:" || $1 == "POSTGRES_PASSWORD:" || $1 == "COLLAB_SECRET:" {
      key = substr($1, 1, length($1)-1)
      sub(/"[^"]*"/, "\"" ENVIRON[key] "\"")
    }
    { print }
    ENVIRON["THINKFLOW_FAST_HEALTH"] == "1" && /^  (app|collaboration):$/ {
      period = ENVIRON[$1 == "app:" ? "app_period" : "collab_period"]
      print "    healthcheck: {start_period: " period ", start_interval: 1s}"
    }
  ' > "$work/docker-compose.yml"
grep -Fq '"127.0.0.1:0:8080"' "$work/docker-compose.yml"
compose=(docker compose --env-file /dev/null -p "$project" -f "$work/docker-compose.yml")
cleanup() {
  local status=$?
  if (( status != 0 )); then
    "${compose[@]}" logs --tail=80 2>&1 | awk '
      !/Thinkflow 首次初始化码/ && !index($0, ENVIRON["DB_PASSWORD"]) && !index($0, ENVIRON["POSTGRES_PASSWORD"]) && !index($0, ENVIRON["COLLAB_SECRET"])
    ' >&2 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans || status=1
  # Reclaim only this test's bind mounts, including the private database directory.
  if [[ -d "$work/data" ]]; then
    docker run --rm --pull never --network none --entrypoint chown \
      --mount "type=bind,source=$work,target=/drill" "$database" -Rh --reference=/drill /drill/data || status=1
  fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
"${compose[@]}" config --format json | jq -e --arg app "$1" --arg db "$database" --arg collab "$collaboration" \
  '.services.app.image == $app and .services.postgres.image == $db and .services.app.pull_policy == "always"
   and (.services | keys == ["app","collaboration","postgres"])
   and .services.collaboration.image == $collab
   and .services.app.environment.COLLAB_SECRET == env.COLLAB_SECRET
   and .services.collaboration.environment == {"COLLAB_SECRET":env.COLLAB_SECRET}
   and (.services.app.environment | has("POSTGRES_PASSWORD") | not)
   and .services.app.environment.DB_PASSWORD == env.DB_PASSWORD
   and .services.postgres.environment.DB_PASSWORD == env.DB_PASSWORD
   and .services.postgres.environment.POSTGRES_PASSWORD == env.POSTGRES_PASSWORD
   and any(.services.postgres.volumes[]; .target == "/var/lib/postgresql")' >/dev/null
"${compose[@]}" up --no-build --pull never --wait --wait-timeout 240 -d app
# Guard against a Compose override replacing any part of the real probes.
if [[ ${THINKFLOW_FAST_HEALTH:-} == 1 ]]; then
  for service in app collaboration; do
    image=$1
    if [[ $service == collaboration ]]; then image=$collaboration; fi
    original=$(docker image inspect "$image" --format '{{json .Config.Healthcheck}}')
    id=$("${compose[@]}" ps -q "$service")
    docker inspect "$id" --format '{{json .Config.Healthcheck}}' |
      jq -e --argjson expected "$original" '. == ($expected + {StartInterval: 1000000000})' >/dev/null
  done
fi
base="http://$("${compose[@]}" port app 8080)"
http=(curl --fail --silent --show-error --max-time 20)
"${http[@]}" "$base/api/health" | jq -e '.status == "ok"' >/dev/null
"${http[@]}" "$base/api/setup" | jq -e '.required == true' >/dev/null
"${compose[@]}" exec -T collaboration node --input-type=module -e '
  import assert from "node:assert/strict"
  assert.notEqual(process.getuid(), 0)
  assert(process.env.COLLAB_SECRET.length >= 32)
  assert.equal(process.env.DB_PASSWORD, undefined)
  assert.equal(process.env.POSTGRES_PASSWORD, undefined)
  for (const url of ["http://app:8080/api/live/internal", "http://127.0.0.1:1234/invalidate"]) {
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 403, url)
  }
'
echo 'PASS internal collaboration endpoints reject unauthenticated requests'
"${compose[@]}" exec -T postgres sh -ec 'test "$PGDATA" = /var/lib/postgresql/18/docker && test "$(cat "$PGDATA/PG_VERSION")" = 18'
"${compose[@]}" exec -T postgres psql -U "$DB_USER" -d "$DB_NAME" -Atc \
  "SELECT current_setting('server_version_num'), rolsuper FROM pg_roles WHERE rolname = current_user" | grep -Fx '180007|f'
"${compose[@]}" exec -T app sh -ec 'grep -Eq "^Uid:[[:space:]]+1000[[:space:]]" /proc/1/status && ! command -v node && test -n "$DB_PASSWORD" && test -z "${POSTGRES_PASSWORD+x}" && test ! -e /run/doc-auth'
for tool in pg_dump pg_restore; do
  "${compose[@]}" exec -T app "$tool" --version | grep -F '(PostgreSQL) 18.7 '
done
"${http[@]}" "$base/" -o "$work/index.html"
grep -Fq '<title>Thinkflow' "$work/index.html"
grep -Fq '<div id="root">' "$work/index.html"
script=$(sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p' "$work/index.html" | head -n1)
[[ -n "$script" ]]
"${http[@]}" "$base$script" -o "$work/client.js"
[[ -s "$work/client.js" ]]
password=$(openssl rand -hex 24)
printf '%s\n' "$password" | "${compose[@]}" exec -T app thinkflow init smoke
"${http[@]}" "$base/api/setup" | jq -e '.required == false' >/dev/null
printf '{"username":"smoke","password":"%s"}' "$password" |
  "${http[@]}" -c "$work/cookie" -H 'Content-Type: application/json' --data-binary @- "$base/api/login" |
  jq -e '.username == "smoke"' >/dev/null
body='{"title":"镜像启动检查","doc":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"正文读写"}]}]}}'
page=$("${http[@]}" -b "$work/cookie" -H 'Content-Type: application/json' --data "$body" "$base/api/pages" | jq -er '.id')
"${http[@]}" -b "$work/cookie" "$base/api/pages/$page" |
  jq -e '.version == 1 and .doc.content[0].content[0].text == "正文读写"' >/dev/null
backup=$("${http[@]}" -b "$work/cookie" -X POST "$base/api/backups" | jq -er '.id')
"${compose[@]}" exec -T app thinkflow verify "$backup"
echo 'PASS PostgreSQL health, frontend JS, native password hashing, login, page creation and readback'
if [[ -n "${CHROMIUM_PATH:-}" ]]; then
  export E2E_ORIGIN="$base" E2E_USER=smoke E2E_PASSWORD="$password"
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '### 浏览器测试 · %s\n\n| 套件 | 耗时 |\n|---|---:|\n' "$THINKFLOW_SUITE" >> "$GITHUB_STEP_SUMMARY"
  fi
  for suite in "${suites[@]}"; do
    start=$SECONDS
    echo "Starting $suite"
    node "$root/tests/e2e/$suite.mjs"
    elapsed=$((SECONDS - start))
    if [[ -n ${THINKFLOW_PASSED_SUITES:-} ]]; then
      printf '%s\n' "$suite" >> "$THINKFLOW_PASSED_SUITES"
    fi
    echo "PASS $suite (${elapsed}s)"
    if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
      printf '| %s | %ss |\n' "$suite" "$elapsed" >> "$GITHUB_STEP_SUMMARY"
    fi
  done
fi
"${compose[@]}" logs --no-color | awk '
  index($0, ENVIRON["DB_PASSWORD"]) || index($0, ENVIRON["POSTGRES_PASSWORD"]) || index($0, ENVIRON["COLLAB_SECRET"]) { leaked = 1 }
  END { if (leaked) { print "Secret found in container logs"; exit 1 } }
'

#!/usr/bin/env bash
set -euo pipefail

# Do not touch database volumes for ad hoc commands such as postgres --version.
if [[ ${1:-} != postgres || $# -gt 1 && ( $2 == --version || $2 == --help ) ]]; then
    exec docker-entrypoint.sh "$@"
fi

# Validate all inputs before initdb can partially initialize a fresh mount.
for key in DB_NAME DB_USER; do
    value=${!key:-}
    if [[ ! $value =~ ^[A-Za-z_][A-Za-z0-9_-]{0,62}$ || ${value,,} =~ ^(postgres$|template[01]$|pg_) ]] ||
       [[ $key == DB_USER && ${value,,} =~ ^(public|none)$ ]]; then
        echo "$key 格式不正确或为保留名称，请检查 compose.yaml 中的数据库配置。" >&2
        exit 1
    fi
done
for key in DB_PASSWORD POSTGRES_PASSWORD; do
    value=${!key:-}
    if [[ ! $value =~ [^[:space:]] || $value == *$'\n'* || $value == *$'\r'* ]]; then
        echo "$key 不能为空或包含换行，请检查 compose.yaml 中的数据库配置。" >&2
        exit 1
    fi
done
if [[ $DB_PASSWORD == "$POSTGRES_PASSWORD" ]]; then
    echo 'DB_PASSWORD 和 POSTGRES_PASSWORD 必须使用不同的密码。' >&2
    exit 1
fi
export POSTGRES_DB="$DB_NAME" POSTGRES_USER=postgres

root=/var/lib/postgresql
if [[ "$PGDATA" != "$root/18/docker" ]]; then
    echo 'Thinkflow 需要 PostgreSQL 18.7 的默认数据目录 /var/lib/postgresql/18/docker。' >&2
    exit 1
fi
version="$PGDATA/PG_VERSION"
incomplete() {
    echo 'Thinkflow 数据库初始化中断或 DB_NAME、DB_USER 与原卷不匹配。请核对原卷和日志，保留现有数据。全新安装可使用独立项目和空卷。' >&2
    exit 1
}
if [[ -f "$version" && $(<"$version") != "$PG_MAJOR" ]]; then
    echo '此数据卷的 PostgreSQL 主版本不兼容。请使用独立的新项目和空数据卷。' >&2
    exit 1
fi

# initdb writes PG_VERSION before creating the application role or database.
if [[ -f "$version" ]]; then
    printf '%s\n%s\n' "$DB_NAME" "$DB_USER" | cmp -s - "$PGDATA/.thinkflow-ready" || incomplete
else
    # Check the volume root, not just the new version-specific PGDATA.
    shopt -s nullglob dotglob
    existing=("$root"/*)
    (( ${#existing[@]} == 0 )) || incomplete
fi

exec docker-entrypoint.sh "$@"

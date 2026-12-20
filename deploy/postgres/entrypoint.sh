#!/usr/bin/env bash
set -euo pipefail

# Do not touch database volumes for ad hoc commands such as postgres --version.
if [[ ${1:-} != postgres || $# -gt 1 && ( $2 == --version || $2 == --help ) ]]; then
    exec docker-entrypoint.sh "$@"
fi

auth=/run/doc-auth
version="$PGDATA/PG_VERSION"
if [[ -f "$version" && $(<"$version") != "$PG_MAJOR" ]]; then
    echo '此数据卷的 PostgreSQL 主版本不兼容。请使用独立的新项目和空数据卷。' >&2
    exit 1
fi

# Never replace missing credentials for an existing cluster.
mkdir -p "$auth"
for name in db-password admin-password; do
    file="$auth/$name"
    if [[ ! -s "$file" ]]; then
        if [[ -f "$version" ]]; then
            echo "已有数据库缺少 $name，请检查原 db-auth 卷。" >&2
            exit 1
        fi
        tmp=$(mktemp "$auth/.$name.XXXXXX")
        trap 'rm -f "$tmp"' EXIT
        od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$tmp"
        chown postgres:1000 "$tmp"
        if [[ $name == db-password ]]; then
            chmod 0440 "$tmp"
        else
            chmod 0400 "$tmp"
        fi
        mv "$tmp" "$file"
        trap - EXIT
    fi
done

exec docker-entrypoint.sh "$@"

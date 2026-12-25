#!/usr/bin/env bash
set -euo pipefail

# Do not touch database volumes for ad hoc commands such as postgres --version.
if [[ ${1:-} != postgres || $# -gt 1 && ( $2 == --version || $2 == --help ) ]]; then
    exec docker-entrypoint.sh "$@"
fi

auth=/run/doc-auth
root=/var/lib/postgresql
if [[ "$PGDATA" != "$root/18/docker" ]]; then
    echo 'Thinkflow 需要 PostgreSQL 18.7 的默认数据目录 /var/lib/postgresql/18/docker。' >&2
    exit 1
fi
version="$PGDATA/PG_VERSION"
started="$auth/.thinkflow-init"
finished="$PGDATA/.thinkflow-ready"
incomplete() {
    echo 'Thinkflow 数据库初始化中断或 pgdata 与 db-auth 卷不匹配。请核对原卷和日志，保留现有数据。全新安装可使用独立项目和空卷。' >&2
    exit 1
}
if [[ -f "$version" && $(<"$version") != "$PG_MAJOR" ]]; then
    echo '此数据卷的 PostgreSQL 主版本不兼容。请使用独立的新项目和空数据卷。' >&2
    exit 1
fi

# initdb writes PG_VERSION before creating the application role or database.
# A restart requires the matching markers written by this installation.
if [[ -f "$version" ]]; then
    for name in db-password admin-password; do
        if [[ ! -s "$auth/$name" ]]; then
            echo "已有数据库缺少 $name，请检查原 db-auth 卷。" >&2
            exit 1
        fi
    done
    [[ -s "$started" && -s "$finished" ]] && cmp -s "$started" "$finished" || incomplete
    exec docker-entrypoint.sh "$@"
fi

# Check the volume root, not just the new version-specific PGDATA. A prior
# installation at the root must be rejected before generating any credentials.
shopt -s nullglob dotglob
existing=("$root"/* "$auth"/*)
(( ${#existing[@]} == 0 )) || incomplete
mkdir -p "$auth"
for name in .thinkflow-init db-password admin-password; do
    tmp=$(mktemp "$auth/.$name.XXXXXX")
    trap 'rm -f "$tmp"' EXIT
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$tmp"
    chown postgres:1000 "$tmp"
    if [[ $name == db-password ]]; then
        chmod 0440 "$tmp"
    else
        chmod 0400 "$tmp"
    fi
    mv "$tmp" "$auth/$name"
    trap - EXIT
done

exec docker-entrypoint.sh "$@"

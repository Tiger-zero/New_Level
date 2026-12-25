#!/usr/bin/env bash
set -euo pipefail

# Do not touch database volumes for ad hoc commands such as postgres --version.
if [[ ${1:-} != postgres || $# -gt 1 && ( $2 == --version || $2 == --help ) ]]; then
    exec docker-entrypoint.sh "$@"
fi

auth=/run/doc-auth
version="$PGDATA/PG_VERSION"
started="$auth/.thinkflow-init"
finished="$PGDATA/.thinkflow-ready"
incomplete() {
    echo 'Thinkflow数据库初始化中断或 pgdata 与 db-auth 卷不匹配。请核对原卷和日志，保留现有数据。全新安装可使用独立项目和空卷。' >&2
    exit 1
}
if [[ -f "$version" && $(<"$version") != "$PG_MAJOR" ]]; then
    echo '此数据卷的 PostgreSQL 主版本不兼容。请使用独立的新项目和空数据卷。' >&2
    exit 1
fi

# initdb writes PG_VERSION before creating the application role or database.
# Only accept a matching pair, or two absent markers for a legacy 17.6 volume.
if [[ -f "$version" ]]; then
    for name in db-password admin-password; do
        if [[ ! -s "$auth/$name" ]]; then
            echo "已有数据库缺少 $name，请检查原 db-auth 卷。" >&2
            exit 1
        fi
    done
    if [[ -e "$started" || -e "$finished" ]]; then
        [[ -s "$started" && -s "$finished" ]] && cmp -s "$started" "$finished" || incomplete
    else
        echo '检测到无初始化标记的旧卷。请以业务连接健康检查为准，如未通过请核对 pgdata、db-auth 和初始化日志。' >&2
    fi
    exec docker-entrypoint.sh "$@"
fi

# Never bootstrap over partial data or credentials from another deployment.
shopt -s nullglob dotglob
existing=("$PGDATA"/* "$auth"/*)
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

#!/usr/bin/env bash
set -euo pipefail

# Check TCP password authentication via the container address.
host=$(hostname -i 2>/dev/null) || host=127.0.0.1
export PGCONNECT_TIMEOUT=2
probe=(psql -XwqAt -h "${host%% *}" -v ON_ERROR_STOP=1)
if PGPASSWORD="$DB_PASSWORD" "${probe[@]}" -U "$DB_USER" -d "$DB_NAME" \
     -c "SELECT 1 FROM pg_database WHERE datname = current_database()
         AND current_setting('server_version_num') = '180007'
         AND pg_get_userbyid(datdba) = current_user AND current_setting('is_superuser') = 'off'" |
   grep -qx 1 &&
   PGPASSWORD="$POSTGRES_PASSWORD" "${probe[@]}" -U postgres -d postgres -c 'SELECT 1' | grep -qx 1; then
    exit 0
fi
echo 'Thinkflow 数据库连接或所有权检查失败，请核对 compose.yaml 中的数据库配置和首次初始化日志。请勿重置原卷。' >&2
exit 1

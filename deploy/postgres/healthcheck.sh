#!/usr/bin/env bash
set -euo pipefail

# Use the container address to exercise
# the same TCP password authentication as the application on the storage network.
host=$(hostname -i 2>/dev/null) || host=127.0.0.1
if [[ -s /run/doc-auth/db-password ]] &&
   PGPASSWORD="$(</run/doc-auth/db-password)" PGCONNECT_TIMEOUT=2 \
   psql -XwqAt -h "${host%% *}" -U longdoc -d longdoc -v ON_ERROR_STOP=1 \
     -c "SELECT 1 FROM pg_database WHERE datname = current_database()
         AND current_setting('server_version_num') = '180007'
         AND pg_get_userbyid(datdba) = current_user AND current_setting('is_superuser') = 'off'" |
   grep -qx 1; then
    exit 0
fi
echo 'Thinkflow 业务连接或数据库所有权检查失败，请核对 pgdata、db-auth 和首次初始化日志。请勿重置原卷。' >&2
exit 1

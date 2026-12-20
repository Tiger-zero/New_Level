// Run for both the HTTP service and commands launched with docker compose exec.
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'

// Fresh NAS mount preparation and offline verification can run before PostgreSQL.
const passwordFile = process.env.DB_PASSWORD_FILE || '/run/doc-auth/db-password'
if (!process.env.DATABASE_URL && (process.env.DB_PASSWORD_FILE || existsSync(passwordFile))) {
  const password = readFileSync(passwordFile, 'utf8').trim()
  if (!password) throw new Error('数据库密码文件为空')
  process.env.DATABASE_URL = `postgresql://longdoc:${encodeURIComponent(password)}@postgres:5432/longdoc`
}

if (process.argv[1]?.endsWith('/server/main.mjs')) {
  const assets = process.env.ASSET_DIR || '/data/assets'
  for (const dir of [assets, process.env.BACKUP_DIR || '/backups']) {
    try { accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK) }
    catch {
      console.error(dir + ' 不可读写。新空目录请按部署手册运行 prepare-data.mjs，已有目录请检查 UID/GID 1000:1000 的访问权限。')
      if (dir === assets) process.exit(1)
    }
  }
}

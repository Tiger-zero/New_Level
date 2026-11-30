// Run for both the HTTP service and commands launched with docker compose exec.
import { readFileSync } from 'node:fs'

if (!process.env.DATABASE_URL && process.env.DB_PASSWORD_FILE) {
  const password = readFileSync(process.env.DB_PASSWORD_FILE, 'utf8').trim()
  if (!password) throw new Error('数据库密码文件为空')
  process.env.DATABASE_URL = `postgresql://longdoc:${encodeURIComponent(password)}@postgres:5432/longdoc`
}

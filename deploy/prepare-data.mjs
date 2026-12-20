// Only the two app mount points are eligible. Never walk, chmod or chown
// existing data, or change PostgreSQL and credential volumes from the app.
import { access, chmod, chown, lstat, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'

const dirs = ['/data/assets', '/backups']
try {
  if (process.getuid() !== 0) throw new Error('准备目录请使用 --user 0:0')
  for (const dir of dirs) {
    const info = await lstat(dir)
    if (!info.isDirectory()) throw new Error(dir + ' 必须是独立目录')
    if (!(await readdir(dir)).length) {
      await chown(dir, 1000, 1000)
      await chmod(dir, 0o700)
    }
  }
  process.setgroups([])
  process.setgid(1000)
  process.setuid(1000)
  for (const dir of dirs) {
    await access(dir, constants.R_OK | constants.W_OK | constants.X_OK)
    console.log(dir + ' 可由应用账号读写')
  }
} catch (err) {
  console.error('无法准备目录。请核对 NAS 挂载和容器内 1000:1000 的权限，已有数据不会被递归修改。', err.message)
  process.exitCode = 1
}

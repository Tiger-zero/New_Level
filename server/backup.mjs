import { backupSession, performBackup } from './backups.mjs'
import { restore, verifyPackage } from './backup-files.mjs'

const [command, id] = process.argv.slice(2)
try {
  if (command === 'backup') {
    console.log((await performBackup()).id)
  } else if (command === 'verify') {
    // Offline verification also works on a read-only copy with no database.
    const {item} = await verifyPackage(id)
    console.log(`已校验 ${id}（${item.assets} 个独立附件文件，共 ${item.bytes} 字节）`)
  } else if (command === 'restore') {
    await backupSession(client => restore(client,id),true)
  } else {
    console.error('用法：node server/backup.mjs backup | verify <备份目录名> | restore <备份目录名>')
    process.exitCode = 2
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}

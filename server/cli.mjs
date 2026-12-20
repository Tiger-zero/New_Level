import {Writable} from 'node:stream'
import {createInterface} from 'node:readline/promises'
import {pool,migrate,rebuildIndexes} from './db.mjs'
import {initializeFromCLI} from './setup.mjs'

async function readPassword() {
  if (!process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    return Buffer.concat(chunks).toString().replace(/\r?\n$/, '')
  }
  const silent = new Writable({write(_chunk,_encoding,done) { done() }})
  const rl = createInterface({input:process.stdin, output:silent, terminal:true})
  try {
    process.stderr.write('管理员密码（至少 12 个字符，输入时隐藏）：')
    const password = await rl.question('')
    process.stderr.write('\n再次输入：')
    if (password !== await rl.question('')) throw new Error('两次密码不一致')
    return password
  } finally {rl.close();process.stderr.write('\n')}
}

try {
  const [command,username] = process.argv.slice(2)
  if (command === 'init') {
    if (!username || username.length > 100 || username.trim() !== username) throw new Error('用法：node server/cli.mjs init 用户名')
    const password = await readPassword()
    await migrate()
    await initializeFromCLI(username, password)
    console.log('管理员账号已创建')
  } else if (command === 'reindex') {
    await migrate()
    console.log('已重建页数',await rebuildIndexes())
  } else throw new Error('支持的命令：init 用户名、reindex')
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
} finally {await pool.end()}

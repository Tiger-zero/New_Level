// Run against locally loaded images. No existing Compose project is used.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { cacheFile, downCompose, runCompose, writeTestCompose } from './compose-helper.mjs'

const project = 'jiance-cache-' + randomUUID()
const output = await mkdtemp(join(tmpdir(), project))
let cache = false
const password = randomBytes(18).toString('hex')
function compose(args, input) {
  return runCompose(output, project, cache ? ['-f', cacheFile, ...args] : args, input)
}
const up = () => compose(['up','--wait','--wait-timeout','180','-d','--pull','never','--remove-orphans'])
const keys = (...command) => compose(['exec','-T','redis','redis-cli','--raw',...command])
async function exercise(phase, cached) {
  const origin = 'http://' + compose(['port','app','8080'])
  execFileSync(process.execPath,['tests/e2e/cache.mjs',phase], {
    env:{ ...process.env,E2E_ORIGIN:origin,E2E_USER:'writer',E2E_PASSWORD:password,E2E_OUTPUT:output },
  })
  if (!cached) return console.log('PASS',phase,'无缓存时大纲跳转、保存、刷新')
  const {cacheKey} = JSON.parse(await readFile(join(output,'cache-'+phase+'.json'),'utf8'))
  const ttl = Number(keys('TTL',cacheKey))
  assert(ttl > 0 && ttl <= 600, '未写入有效缓存')
  console.log('PASS',phase,'大纲跳转、保存、刷新，缓存 TTL',ttl)
}
try {
  await writeTestCompose(output)
  up()
  assert.deepEqual(compose(['ps','--services']).split('\n').sort(),['app','postgres'])
  compose(['exec','-T','app','sh','-ec','test -z "$REDIS_URL" && test "$(id -u)" = 1000'])
  compose(['exec','-T','app','node','server/cli.mjs','init','writer'],password+'\n')
  await exercise('default',false)
  cache = true
  up()
  assert.deepEqual(compose(['ps','--services']).split('\n').sort(),['app','postgres','redis'])
  assert.equal(compose(['exec','-T','app','printenv','REDIS_URL']),'redis://redis:6379')
  await exercise('enabled',true)
  const id = compose(['ps','-q','app'])
  compose(['stop','redis'])
  await exercise('stopped',false)
  compose(['start','redis'])
  for (let i=0;i<30;i++) {
    if (keys('CLIENT','LIST').split('\n').length>1) break
    await delay(500)
  }
  await exercise('reconnected',true)
  assert.equal(compose(['ps','-q','app']),id)
  cache = false
  up()
  assert.deepEqual(compose(['ps','--all','--services']).split('\n').sort(),['app','postgres'])
  compose(['exec','-T','app','sh','-ec','test -z "$REDIS_URL"'])
  console.log('PASS 关闭缓存并切回双容器')
} finally {
  try { downCompose(output, project) }
  finally { await rm(output,{recursive:true,force:true}) }
}

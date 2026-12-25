import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
export const cacheFile = join(root, 'deploy/compose.cache.yaml')
const env = { ...process.env }
delete env.COMPOSE_FILE
delete env.COMPOSE_PROFILES
// Local NAS templates interpolate these. Do not inherit the developer's IDs.
delete env.PUID
delete env.PGID

// Keep credentials stable across restarts, but restore into a different role
// and database. Exercise password characters with meaning in SQL and URIs.
const databases = new Map()
function database(project) {
  if (!databases.has(project)) {
    const suffix = randomBytes(6).toString('hex')
    databases.set(project, {
      DB_NAME: 'Notes-' + suffix,
      DB_USER: 'Writer_' + suffix,
      DB_PASSWORD: randomBytes(24).toString('hex') + "@:/?#$%' +",
      POSTGRES_PASSWORD: randomBytes(24).toString('hex') + '@:/#',
    })
  }
  return databases.get(project)
}

export function psqlArgs(project) {
  const { DB_USER, DB_NAME } = database(project)
  return ['psql', '-XqwAt', '-v', 'ON_ERROR_STOP=1', '-U', DB_USER, '-d', DB_NAME]
}

// Keep test changes confined to a temporary copy of the deployment file.
export async function writeTestCompose(dir, { build = false, bind = false } = {}) {
  const source = join(root, build ? 'compose.yaml' : bind ? 'nas/local/docker-compose.yml' : 'deploy/docker-compose.yml')
  let yaml = await readFile(source, 'utf8')
  function replace(pattern, value) {
    assert.match(yaml, pattern, 'Compose 配置已变化，请检查测试副本 ' + pattern)
    yaml = yaml.replace(pattern, () => value)
  }
  replace(/"8923:8080"/, '"127.0.0.1:0:8080"')
  if (build) {
    // Both build contexts must refer back to the checkout.
    replace(/^    build: \.$/m, '    build: ' + JSON.stringify(root))
    replace(/^    build: \.\/deploy\/postgres$/m, '    build: ' + JSON.stringify(join(root, 'deploy/postgres')))
  } else {
    const app = env.THINKFLOW_IMAGE || 'localhost/thinkflow:local'
    const postgres = env.THINKFLOW_POSTGRES_IMAGE || 'localhost/thinkflow:postgres-18.7'
    replace(bind ? /tiger2896\/new_level:latest/g : /localhost\/thinkflow:local/, app)
    replace(bind ? /tiger2896\/new_level:postgres-18\.7/ : /localhost\/thinkflow:postgres-18\.7/, postgres)
  }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'docker-compose.yml'), yaml, { flag: 'wx' })
}

export function runCompose(dir, project, args, input, identity = {}) {
  try {
    return execFileSync('docker', ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'docker-compose.yml', ...args], {
      env: { ...env, ...database(project), ...identity }, cwd: dir, encoding: 'utf8', input, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    // A failed read may include the setup code or rendered database passwords.
    if (args[0] === 'logs' || args[0] === 'config') throw Error('无法读取 Compose ' + args[0])
    throw error
  }
}

// A failure preparing the first site can leave the other site unconfigured.
export function downCompose(dir, project, { build = false } = {}) {
  if (existsSync(join(dir, 'docker-compose.yml'))) {
    // Remove project-local build tags only, keeping preloaded deployment images.
    runCompose(dir, project, ['down', '--volumes', '--remove-orphans', ...(build ? ['--rmi', 'local'] : [])])
  }
}

export function setupCode(logs) {
  return /Thinkflow 首次初始化码：([\w-]{32})(?![\w-])/.exec(logs)?.[1]
}

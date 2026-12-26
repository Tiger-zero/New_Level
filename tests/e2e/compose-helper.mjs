import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const env = { ...process.env }
delete env.COMPOSE_FILE
delete env.COMPOSE_PROFILES
// Do not inherit the developer's NAS IDs.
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
      COLLAB_SECRET: randomBytes(32).toString('hex'),
    })
  }
  return databases.get(project)
}

export function psqlArgs(project) {
  const { DB_USER, DB_NAME } = database(project)
  return ['psql', '-XqwAt', '-v', 'ON_ERROR_STOP=1', '-U', DB_USER, '-d', DB_NAME]
}

// Keep test changes confined to a temporary copy of the deployment file.
export async function writeTestCompose(dir, project, { build = false, bind = false, productionHealth = false } = {}) {
  let yaml = await readFile(join(root, 'compose.yaml'), 'utf8')
  function replace(pattern, value) {
    assert(pattern.test(yaml), 'Compose 配置已变化，请检查测试副本 ' + pattern)
    yaml = yaml.replace(pattern, () => value)
  }
  replace(/"8923:8080"/, '"127.0.0.1:0:8080"')
  // Exercise the same inline values as a private deployment, including Compose's dollar escaping.
  for (const [key, value] of Object.entries(database(project))) {
    const field = new RegExp('(?<=^ +)' + key + ': .*$', 'gm')
    replace(field, key + ': ' + JSON.stringify(value.replaceAll('$', () => '$$')))
  }
  if (!bind) {
    // Restore drills share the source project's backups as a read-only named volume.
    replace(/\.\/data\/app\/assets:/, 'assets:')
    replace(/\.\/data\/app\/backups:/, 'backups:')
    replace(/\.\/data\/pgdata:/, 'pgdata:')
    yaml += '\nvolumes: {assets: {}, backups: {}, pgdata: {}}\n'
  }
  if (build) {
    // All build contexts must refer back to the checkout.
    replace(/image: tiger2896\/new_level:latest/, 'build: ' + JSON.stringify(root))
    replace(/image: tiger2896\/new_level:collaboration/, 'build: ' + JSON.stringify(join(root, 'collaboration')))
    replace(/image: tiger2896\/new_level:postgres-18\.7/, 'build: ' + JSON.stringify(join(root, 'deploy/postgres')))
    replace(/^    pull_policy: always\n/gm, '')
  } else {
    const app = env.THINKFLOW_IMAGE || 'localhost/thinkflow:local'
    const collaboration = env.THINKFLOW_COLLABORATION_IMAGE || 'localhost/thinkflow:collaboration'
    replace(/tiger2896\/new_level:latest/, app)
    replace(/tiger2896\/new_level:collaboration/, collaboration)
    replace(/tiger2896\/new_level:postgres-18\.7/, env.THINKFLOW_POSTGRES_IMAGE || 'localhost/thinkflow:postgres-18.7')
    replace(/pull_policy: always/g, 'pull_policy: never')
    // Compose requires start_period alongside start_interval. Preserve each
    // image's grace period and check more often only while it is starting.
    if (env.THINKFLOW_FAST_HEALTH === '1' && !productionHealth) {
      for (const [service, image] of Object.entries({ app, collaboration })) {
        const period = execFileSync('docker', ['image', 'inspect', image, '--format',
          '{{.Config.Healthcheck.StartPeriod}}'], { encoding: 'utf8' }).trim()
        replace(new RegExp('^  ' + service + ':$', 'm'),
          `  ${service}:\n    healthcheck: {start_period: ${period}, start_interval: 1s}`)
      }
    }
  }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'docker-compose.yml'), yaml, { flag: 'wx', mode: 0o600 })
}

export function runCompose(dir, project, args, input, identity = {}) {
  try {
    return execFileSync('docker', ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'docker-compose.yml', ...args], {
      env: { ...env, ...identity }, cwd: dir, encoding: 'utf8', input, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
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

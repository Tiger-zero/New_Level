import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
export const cacheFile = join(root, 'deploy/compose.cache.yaml')
const env = { ...process.env }
delete env.COMPOSE_FILE
delete env.COMPOSE_PROFILES

// Keep test changes confined to a temporary copy of the deployment file.
export async function writeTestCompose(dir, { build = false, bind = false } = {}) {
  const source = join(root, build ? 'compose.yaml' : 'deploy/docker-compose.yml')
  let yaml = await readFile(source, 'utf8')
  function replace(pattern, value) {
    assert.match(yaml, pattern, 'Compose 配置已变化，请检查测试副本 ' + pattern)
    yaml = yaml.replace(pattern, () => value)
  }
  replace(/^      - "8923:8080"$/m, '      - "127.0.0.1:0:8080"')
  if (build) {
    // Both build contexts must refer back to the checkout.
    replace(/^    build: \.$/m, '    build: ' + JSON.stringify(root))
    replace(/^    build: \.\/deploy\/postgres$/m, '    build: ' + JSON.stringify(join(root, 'deploy/postgres')))
  } else if (env.JIANCE_IMAGE) {
    replace(/^    image: "?localhost\/jiance:local"?$/m, '    image: ' + JSON.stringify(env.JIANCE_IMAGE))
  }
  if (!build && env.JIANCE_POSTGRES_IMAGE) {
    replace(/^    image: "?localhost\/jiance:postgres-17\.6"?$/m, '    image: ' + JSON.stringify(env.JIANCE_POSTGRES_IMAGE))
  }
  if (bind) {
    replace(/^      - assets:\/data\/assets$/m, '      - ./data/assets:/data/assets')
    replace(/^      - backups:\/backups$/m, '      - ./backups:/backups')
    replace(/^      - pgdata:\/var\/lib\/postgresql\/data$/m, '      - ./data/pgdata:/var/lib/postgresql/data')
  }
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'docker-compose.yml'), yaml, { flag: 'wx' })
}

export function runCompose(dir, project, args, input) {
  try {
    return execFileSync('docker', ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'docker-compose.yml', ...args], {
      env, cwd: dir, encoding: 'utf8', input, maxBuffer: 4 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    // A failed log read may include the one-time setup code in its captured output.
    if (args[0] === 'logs') throw Error('无法读取初始化日志')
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
  return /简册首次初始化码：([\w-]{32})(?![\w-])/.exec(logs)?.[1]
}

// Production-image checks need only two leaf packages from the root lock.
// Keep the full frontend install in the test job and the production build.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(process.env.RUNNER_TEMP, 'verify-deps')
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const manifest = { name: 'thinkflow-verify', private: true, devDependencies: {} }
const packages = { '': manifest }
for (const name of ['playwright-core', 'fflate']) {
  const path = 'node_modules/' + name
  const item = lock.packages[path]
  if (!item?.integrity || item.dependencies || item.optionalDependencies || item.peerDependencies) {
    throw new Error('Review the verification dependency tree for ' + name)
  }
  manifest.devDependencies[name] = item.version
  packages[path] = item
}
mkdirSync(dir)
writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: lock.lockfileVersion, packages }))
execFileSync('npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' })
symlinkSync(join(dir, 'node_modules'), 'tests/e2e/node_modules', 'dir')

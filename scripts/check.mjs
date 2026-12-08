import { readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { configuration } from './config.mjs'
async function check(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name)
    if (entry.isDirectory()) await check(file)
    else if (/\.(m?js)$/.test(file)) {
      const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
      if (result.status !== 0) throw Error(`Syntax check failed: ${file}`)
    }
  }
}
await check('src')
await check('scripts')
await configuration('local')
console.log('后端语法与独立资源配置检查通过')

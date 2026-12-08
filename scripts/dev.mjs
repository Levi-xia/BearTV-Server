import { spawnSync } from 'node:child_process'
import { configuration } from './config.mjs'

const config = await configuration('local')
const result = spawnSync(process.execPath, [
  'node_modules/wrangler/bin/wrangler.js',
  'dev',
  '-c',
  config.apiFile,
  '-c',
  config.roomFile,
  '--persist-to',
  '.wrangler/state',
], { stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status || 1)

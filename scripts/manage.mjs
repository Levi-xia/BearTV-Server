import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { configuration } from './config.mjs'
import { hashPassword, randomSalt, PASSWORD_ITERATIONS } from '../src/lib/crypto.js'
import { validateUsername, validatePassword } from '../src/lib/auth.js'

const [action, environment] = process.argv.slice(2)
if (!['migrate', 'admin', 'deploy'].includes(action) || !['local', 'production'].includes(environment)) throw Error('Usage: manage.mjs <migrate|admin|deploy> <local|production>')
const config = await configuration(environment)
function wrangler(args) {
  const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { stdio: 'inherit' })
  if (result.status !== 0) throw Error('Wrangler 命令失败，请先 npm install 并检查配置')
}
const remote = environment === 'local' ? ['--local', '--persist-to', '.wrangler/state'] : ['--remote']
if (action === 'migrate') wrangler(['d1', 'migrations', 'apply', config.database, '-c', config.apiFile, ...remote])
if (action === 'deploy') {
  if (environment === 'local') throw Error('local 只用于开发')
  wrangler(['deploy', '-c', config.roomFile])
  wrangler(['deploy', '-c', config.apiFile])
}
if (action === 'admin') {
  if (!stdin.isTTY) throw Error('管理员初始化需要交互终端，不接受明文密码命令参数')
  const rl = createInterface({ input: stdin, output: stdout })
  const username = (await rl.question('管理员用户名：')).trim()
  rl.close()
  validateUsername(username)
  stdout.write('管理员密码（不显示）：')
  const password = await new Promise((resolve, reject) => {
    let value = ''
    function cleanup() { stdin.setRawMode(false); stdin.off('data', receive); stdin.pause(); stdout.write('\n') }
    function receive(data) {
      for (const char of data.toString()) {
        if (char === '\u0003') { cleanup(); reject(Error('已取消')); return }
        if (char === '\r' || char === '\n') { cleanup(); resolve(value); return }
        if (char === '\u007f') value = value.slice(0, -1)
        else value += char
      }
    }
    stdin.setRawMode(true); stdin.resume(); stdin.on('data', receive)
  })
  validatePassword(password)
  const salt = randomSalt()
  const hash = await hashPassword(password, salt)
  const now = Date.now()
  const directory = await mkdtemp(join(tmpdir(), 'beartv-admin-'))
  const file = join(directory, 'init.sql')
  try {
    const sql = `INSERT INTO users(id,username,password_hash,password_salt,password_iterations,role,disabled,created_at,updated_at)
      SELECT '${crypto.randomUUID()}','${username}','${hash}','${salt}',${PASSWORD_ITERATIONS},'admin',0,${now},${now}
      WHERE NOT EXISTS(SELECT 1 FROM users);`
    await writeFile(file, sql, { mode: 0o600 })
    wrangler(['d1', 'execute', config.database, '-c', config.apiFile, ...remote, '--file', file])
    console.log('初始化命令完成；如果账号已存在则不会新增管理员。')
  } finally { await rm(directory, { recursive: true, force: true }) }
}

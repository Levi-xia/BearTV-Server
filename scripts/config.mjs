import { access, copyFile, readFile } from 'node:fs/promises'

export const DEFAULT_API_CONFIG = 'wrangler.api.local.toml'
export const DEFAULT_ROOMS_CONFIG = 'wrangler.rooms.local.toml'
export const UNCONFIGURED_DATABASE_ID = '00000000-0000-0000-0000-000000000000'

async function exists(file) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

export async function ensureLocalConfiguration() {
  if (!await exists(DEFAULT_API_CONFIG)) {
    await copyFile('wrangler.api.example.toml', DEFAULT_API_CONFIG)
  }
  if (!await exists(DEFAULT_ROOMS_CONFIG)) {
    await copyFile('wrangler.rooms.example.toml', DEFAULT_ROOMS_CONFIG)
  }
  return { apiFile: DEFAULT_API_CONFIG, roomFile: DEFAULT_ROOMS_CONFIG }
}

export async function configuration(environment) {
  const customApi = process.env.BEARTV_API_CONFIG?.trim()
  const customRooms = process.env.BEARTV_ROOMS_CONFIG?.trim()
  const local = await ensureLocalConfiguration()
  const apiFile = customApi || local.apiFile
  const roomFile = customRooms || local.roomFile
  if (!await exists(apiFile)) throw Error(`API 配置文件不存在：${apiFile}`)
  if (!await exists(roomFile)) throw Error(`房间配置文件不存在：${roomFile}`)
  const texts = await Promise.all([apiFile, roomFile].map(file => readFile(file, 'utf8')))
  const values = validateConfiguration(texts, environment)
  return { apiFile, roomFile, database: values[0].database }
}

export function validateConfiguration(texts, environment) {
  const values = texts.map(text => ({
    name: /^name = "([^"]+)"/m.exec(text)?.[1],
    id: /database_id = "([^"]+)"/.exec(text)?.[1],
    database: /database_name = "([^"]+)"/.exec(text)?.[1],
  }))
  const service = /service = "([^"]+)"/.exec(texts[0])?.[1]
  if (values.some(value =>
    !value.name || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.name)
    || !value.database || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.database))
    || service !== values[1].name
    || values[0].name === values[1].name
    || values.some(value => !/^[a-f0-9-]{36}$/.test(value.id || ''))
    || values[0].id !== values[1].id
    || values[0].database !== values[1].database) {
    throw Error('API 与房间 Worker 的部署资源配置不一致')
  }
  if (environment !== 'local' && values[0].id === UNCONFIGURED_DATABASE_ID) {
    throw Error('请先新建 D1，并在本地 Wrangler 配置中填写同一个 database_id')
  }
  const originMode = /ORIGIN_MODE\s*=\s*"([^"]+)"/.exec(texts[0])?.[1]
  if (!['any', 'allowlist', 'subdomain'].includes(originMode || '')) {
    throw Error('ORIGIN_MODE 配置无效')
  }
  if (environment !== 'local' && originMode === 'any') {
    throw Error('生产环境不允许 ORIGIN_MODE = "any"')
  }
  return values
}

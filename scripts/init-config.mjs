import { ensureLocalConfiguration } from './config.mjs'

const files = await ensureLocalConfiguration()
console.log(`本地配置已就绪：${files.apiFile}、${files.roomFile}`)
console.log('请仅在本地修改这两个文件；它们已被 .gitignore 排除。')

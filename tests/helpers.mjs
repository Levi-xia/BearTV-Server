import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { randomSalt, hashPassword, PASSWORD_ITERATIONS } from '../src/lib/crypto.js'

export function database() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync(new URL('../db/migrations/0001_initial.sql', import.meta.url), 'utf8'))
  function prepare(sql, params = []) {
    return {
      bind(...values) { return prepare(sql, values) },
      async first() { return sqlite.prepare(sql).get(...params) ?? null },
      async all() { return { results: sqlite.prepare(sql).all(...params) } },
      async run() { return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...params).changes) } } },
    }
  }
  let chain = Promise.resolve()
  return {
    sqlite, prepare,
    batch(statements) {
      const task = chain.then(async () => {
        sqlite.exec('BEGIN')
        try {
          const results = []
          for (const statement of statements) results.push(await statement.run())
          sqlite.exec('COMMIT')
          return results
        } catch (error) { sqlite.exec('ROLLBACK'); throw error }
      })
      chain = task.catch(() => {})
      return task
    },
  }
}
export async function addUser(db, id = 'u1', role = 'user') {
  const salt = randomSalt()
  const hash = await hashPassword('test-password', salt)
  await db.prepare(`INSERT INTO users(id,username,password_hash,password_salt,password_iterations,role,disabled,created_at,updated_at)
    VALUES(?,?,?,?,?,?,0,?,?)`).bind(id,id,hash,salt,PASSWORD_ITERATIONS,role,Date.now(),Date.now()).run()
  return { id, hash }
}
export function context() {
  const data = new Map()
  let alarm = null
  const sockets = []
  let chain = Promise.resolve()
  return {
    sockets,
    storage: {
      async get(key) { return structuredClone(data.get(key)) },
      async put(key, value) { data.set(key, structuredClone(value)) },
      async delete(key) { return data.delete(key) },
      async deleteAll() { data.clear() },
      async list({ prefix = '' } = {}) { return new Map([...data].filter(([key]) => key.startsWith(prefix))) },
      async setAlarm(value) { alarm = value },
      async getAlarm() { return alarm },
      async deleteAlarm() { alarm = null },
    },
    blockConcurrencyWhile(fn) {
      const result = chain.then(fn)
      chain = result.catch(() => {})
      return result
    },
    getWebSockets(member) { return sockets.filter(s => s.readyState === 1 && (!member || s.deserializeAttachment().member === member)) },
    acceptWebSocket(socket) { sockets.push(socket) },
  }
}

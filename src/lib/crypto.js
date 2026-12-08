/**
 * 密码哈希 / 随机数工具（WebCrypto，Worker 与浏览器通用）
 */
const encoder = new TextEncoder()

/**
 * 保留原账号格式的 PBKDF2 参数，每个账号独立保存 iterations。
 * 正式部署需在实际 Worker 计划下验证 CPU 预算后调整新密码参数。
 */
export const PASSWORD_ITERATIONS = 10000

export function toBase64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function fromBase64(value) {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function randomBytes(length = 32) {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  return bytes
}

export function randomBase64Url(length = 32) {
  return toBase64(randomBytes(length))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

export function randomSalt() {
  return toBase64(randomBytes(16))
}

export async function sha256Hex(value) {
  const buffer = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)))
  return Array.from(new Uint8Array(buffer))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
}

export async function hashPassword(password, saltBase64, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      salt: fromBase64(saltBase64),
      iterations,
    },
    key,
    256,
  )
  return toBase64(new Uint8Array(bits))
}

/** 定长比较，避免通过响应时间推测密码哈希 */
export function timingSafeEqual(a, b) {
  const left = String(a || '')
  const right = String(b || '')
  if (left.length !== right.length) return false
  let diff = 0
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i)
  }
  return diff === 0
}

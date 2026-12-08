export class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function json(data, { status = 200, headers = {} } = {}) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } })
}
export const ok = (data = {}, init = {}) => json({ success: true, data }, init)
export const fail = (status, code, message) => json({ success: false, error: { code, message } }, { status })
export const isMissingTableError = error => /no such table|no such column/i.test(String(error?.message || error))
export function errorResponse(error) {
  if (error instanceof HttpError) return fail(error.status, error.code, error.message)
  if (isMissingTableError(error)) return fail(503, 'DB_UNAVAILABLE', '后端数据库未初始化，请联系管理员')
  // Do not log raw requests, credentials, SQL bindings or playback payloads.
  console.error('[api] request failed', error?.name || 'Error')
  return fail(500, 'SERVER_ERROR', '服务暂时不可用，请稍后重试')
}

export async function readJsonBody(request, maxBytes = 512 * 1024) {
  if (Number(request.headers.get('content-length')) > maxBytes) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大')
  const chunks = []
  let size = 0
  const reader = request.body?.getReader()
  if (!reader) return {}
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  try {
    const data = JSON.parse(new TextDecoder().decode(bytes) || '{}')
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
    return data
  } catch {
    throw new HttpError(400, 'BAD_JSON', '请求体格式错误')
  }
}

export function allowedOrigin(request, env) {
  const origin = request.headers.get('origin')
  let parsed
  if (origin) {
    try { parsed = new URL(origin) } catch { throw new HttpError(403, 'BAD_ORIGIN', '来源不允许') }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) throw new HttpError(403, 'BAD_ORIGIN', '来源不允许')
  }
  if (env.ORIGIN_MODE === 'any') return '*'
  if (!origin) return null // Native clients authenticate independently of CORS.
  if (env.ORIGIN_MODE === 'allowlist') {
    if (!String(env.ALLOWED_ORIGINS || '').split(',').map(v => v.trim()).includes(origin)) throw new HttpError(403, 'BAD_ORIGIN', '来源不允许')
    return origin
  }
  if (env.ORIGIN_MODE === 'subdomain') {
    const suffix = String(env.ORIGIN_SUFFIX || '').trim().toLowerCase().replace(/^\./, '')
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(suffix)) {
      throw new HttpError(503, 'ORIGIN_CONFIG_INVALID', '来源校验配置无效')
    }
    const host = parsed.hostname.toLowerCase()
    // Wildcard matches subdomains only, never the apex or a lookalike suffix.
    if (parsed.protocol !== 'https:' || parsed.port !== '' || !host.endsWith(`.${suffix}`)) {
      throw new HttpError(403, 'BAD_ORIGIN', '来源不允许')
    }
    return origin
  }
  throw new HttpError(503, 'ORIGIN_CONFIG_INVALID', '来源校验模式无效')
}

export function withCors(response, origin, requestId) {
  // Preserve the original WebSocket upgrade response.
  if (response.status === 101) return response
  const result = new Response(response.body, response)
  if (origin) result.headers.set('access-control-allow-origin', origin)
  result.headers.set('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS')
  result.headers.set('access-control-allow-headers', 'Authorization, Content-Type, X-Request-ID')
  result.headers.set('access-control-expose-headers', 'X-Request-ID, Retry-After')
  result.headers.set('access-control-max-age', '600')
  result.headers.set('x-request-id', requestId)
  if (origin && origin !== '*') result.headers.append('vary', 'Origin')
  return result
}

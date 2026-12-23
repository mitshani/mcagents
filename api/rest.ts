import type { IncomingMessage, ServerResponse } from 'node:http'
import { ActionError, actions, isFailure } from '../core/actions.js'
import type { ScreenshotResult } from '../core/types.js'
import { routes, type Route } from './routes.js'

const MAX_BODY = 1_000_000

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body ?? null)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

export const sendError = (res: ServerResponse, status: number, error: string, headers?: Record<string, string>) =>
  sendJson(res, status, { ok: false, error }, headers)

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    // Keep draining so the client can read the 413, but stop storing.
    if (size <= MAX_BODY) chunks.push(chunk)
  }
  if (size > MAX_BODY) throw new ActionError(413, `body exceeds ${MAX_BODY} bytes`)
  if (!size) return {}
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new ActionError(415, 'content-type must be application/json')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ActionError(400, 'body is not valid JSON')
  }
}

function readQuery(route: Route, query: URLSearchParams): Record<string, unknown> {
  return Object.fromEntries(
    [...query].map(([key, value]) => {
      const type = route.schema.properties?.[key]?.type
      return [key, value !== '' && (type === 'integer' || type === 'number') ? Number(value) : value]
    }),
  )
}

/** Serve one /v1 request. The caller has already checked Host, Origin and the bearer token. */
export async function handleRest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const matches = routes.filter((r) => r.pattern.test(url.pathname))
  const route = matches.find((r) => r.method === req.method)
  if (!route) {
    req.resume()
    if (!matches.length) return sendError(res, 404, 'not found; see /openapi.json')
    return sendError(res, 405, 'method not allowed', { allow: matches.map((r) => r.method).join(', ') })
  }

  try {
    const raw = route.method === 'POST' ? await readBody(req) : readQuery(route, url.searchParams)
    const parsed = route.input.safeParse(raw)
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      return sendJson(res, 400, { ok: false, error: 'invalid input', issues })
    }
    const botId = route.pattern.exec(url.pathname)?.groups?.botId
    const result = await actions[route.action].run(botId ? { ...parsed.data, botId } : parsed.data)

    if (route.method === 'GET' && route.action === 'screenshot' && !req.headers.accept?.includes('application/json')) {
      const { base64, mime } = result as ScreenshotResult
      const png = Buffer.from(base64, 'base64')
      res.writeHead(200, {
        'content-type': mime,
        'content-length': png.length,
        'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin',
      })
      res.end(png)
      return
    }
    sendJson(res, isFailure(result) ? 422 : route.status, result)
  } catch (err) {
    // Anything that is not an ActionError came from a player driver mid-action.
    sendError(res, err instanceof ActionError ? err.status : 422, err instanceof Error ? err.message : String(err))
  }
}

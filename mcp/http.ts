/**
 * HTTP entrypoint: REST API and MCP Streamable HTTP on one port, sharing one
 * set of players. MCP speaks 2026-07-28, the stateless revision.
 *
 * There are no protocol sessions and no `initialize` handshake any more:
 * every POST is a self-contained request carrying its protocol version and
 * client capabilities in `_meta`. That makes the endpoint serverless-shaped:
 * `createMcpHandler` builds a fresh McpServer per request and keeps nothing
 * between exchanges - while the Minecraft players stay module-level, i.e.
 * owned by the process, not by a connection.
 *
 *   POST /mcp           JSON-RPC request (tools/list, tools/call, server/discover, …)
 *   *    /v1/*          REST API, see api/routes.ts
 *   GET  /openapi.json  OpenAPI 3.1 document
 *   GET  /schema        input JSON Schema per action
 *   GET  /health
 *
 * 2025-era clients are still served through the SDK's stateless legacy
 * fallback. Set MC_MCP_STRICT=1 to reject them and speak 2026-07-28 only.
 *
 *   MC_HTTP_HOST             default 127.0.0.1
 *   MC_HTTP_PORT             default 3922
 *   MC_HTTP_TOKEN            bearer token for /mcp and /v1, required beyond loopback
 *   MC_HTTP_ALLOWED_HOSTS    comma list for Host validation (DNS rebinding guard)
 *   MC_HTTP_ALLOWED_ORIGINS  comma list for Origin validation
 *   MC_MCP_STRICT            "1" = modern-only (reject 2025 clients)
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  createMcpHandler,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { actionSchemas, openapi } from '../api/openapi.js'
import { handleRest, sendError, sendJson } from '../api/rest.js'
import pkg from '../package.json' with { type: 'json' }
import { createServer } from './server.js'

const HOST = process.env.MC_HTTP_HOST ?? '127.0.0.1'
const PORT = Number(process.env.MC_HTTP_PORT ?? 3922)
const TOKEN = process.env.MC_HTTP_TOKEN
if (!TOKEN && !['localhost', '127.0.0.1', '::1'].includes(HOST))
  throw new Error('Set MC_HTTP_TOKEN before binding beyond loopback')
const STRICT = process.env.MC_MCP_STRICT === '1'
const MAX_BODY = 1_000_000
/** The stateless revision this entry serves; `LATEST_PROTOCOL_VERSION` in the SDK is the 2025-era ceiling. */
const PROTOCOL = '2026-07-28'

const log = (msg: string) => console.error(`[mcagents:http] ${msg}`)

const defaultHosts = ['localhost', '127.0.0.1', '[::1]']
if (HOST && HOST !== '0.0.0.0' && HOST !== '::' && !defaultHosts.includes(HOST)) defaultHosts.push(HOST)

const hosts =
  process.env.MC_HTTP_ALLOWED_HOSTS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? defaultHosts
const origins =
  process.env.MC_HTTP_ALLOWED_ORIGINS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean) ?? hosts

/**
 * One handler for the whole process. The factory runs per HTTP request, so
 * each exchange gets a fresh McpServer, while the map of live players in
 * core/actions.ts is shared: two clients drive the same bot.
 */
const handler = createMcpHandler(() => createServer(), {
  legacy: STRICT ? 'reject' : 'stateless',
  responseMode: 'auto',
  maxRequestBodySize: MAX_BODY,
  onerror: (err) => log(`mcp: ${err.message}`),
})

const mcp = toNodeHandler(handler, {
  maxRequestBodySize: MAX_BODY,
  onerror: (err) => log(`transport: ${err.message}`),
})

const tokenDigest = TOKEN ? createHash('sha256').update(`Bearer ${TOKEN}`).digest() : undefined

function authorized(req: IncomingMessage): boolean {
  if (!tokenDigest) return true
  const given = createHash('sha256')
    .update(req.headers.authorization ?? '')
    .digest()
  return timingSafeEqual(given, tokenDigest)
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  // A request target such as `//` does not parse; answer it instead of throwing.
  const url = URL.canParse(req.url ?? '/', 'http://localhost') ? new URL(req.url ?? '/', 'http://localhost') : undefined
  if (!url) return sendError(res, 400, 'invalid request target')
  const { pathname } = url

  if (pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      version: pkg.version,
      transport: 'streamable-http',
      protocol: PROTOCOL,
      mode: 'stateless',
      legacy: STRICT ? 'reject' : 'stateless',
      legacyProtocols: SUPPORTED_PROTOCOL_VERSIONS,
    })
  }

  const isMcp = pathname === '/mcp'
  const refuse = (status: number, code: number, message: string, headers?: Record<string, string>) =>
    isMcp
      ? sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: null }, headers)
      : sendError(res, status, message, headers)

  // DNS-rebinding guards.
  for (const check of [validateHostHeader(req.headers.host, hosts), validateOriginHeader(req.headers.origin, origins)])
    if (!check.ok) return refuse(403, -32000, check.message)

  // The API description holds no player data, so tools can read it without the token.
  if (pathname === '/openapi.json' || pathname === '/schema') {
    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed', { allow: 'GET' })
    return sendJson(res, 200, pathname === '/schema' ? actionSchemas : openapi)
  }

  if (!isMcp && !pathname.startsWith('/v1/')) return sendError(res, 404, 'not found; try /mcp, /v1/bots or /openapi.json')
  if (!authorized(req)) return refuse(401, -32001, 'unauthorized', { 'www-authenticate': 'Bearer' })

  if (isMcp) await mcp(req, res)
  else await handleRest(req, res, url)
}

const httpServer = createHttpServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    log(`request failed: ${err instanceof Error ? err.message : String(err)}`)
    if (!res.headersSent) sendError(res, 500, 'internal error')
    else res.end()
  })
})

httpServer.listen(PORT, HOST, () => {
  log(`streamable HTTP listening on http://${HOST}:${PORT}/mcp`)
  log(
    `protocol ${PROTOCOL} (stateless), legacy ${STRICT ? 'rejected' : `accepted (${SUPPORTED_PROTOCOL_VERSIONS.join(', ')})`}${TOKEN ? ', bearer token required' : ''}`,
  )
  log(`REST API: http://${HOST}:${PORT}/v1/bots, described at /openapi.json`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log(`${signal}: closing`)
    void handler.close()
    httpServer.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000)
  })
}

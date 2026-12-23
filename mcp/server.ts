import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { pathToFileURL } from 'node:url'
import { actionNames, actions, isFailure } from '../core/actions.js'
import type { ScreenshotResult } from '../core/types.js'
import pkg from '../package.json' with { type: 'json' }

const log = (msg: string) => console.error(`[mcagents] ${msg}`)
const text = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value, null, 2) })

/**
 * Build a fully registered MCP server: one `mc_*` tool per entry in
 * core/actions.ts. Both stdio (this file run directly) and Streamable HTTP
 * (mcp/http.ts) call this. Players live in core/actions.ts, not here, so
 * every connected MCP or REST client shares them.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: 'mcagents', version: pkg.version })
  for (const name of actionNames) {
    const { title, description, input, run } = actions[name]
    server.registerTool(`mc_${name}`, { title, description, inputSchema: input }, async (args) => {
      try {
        const result = await run(args)
        if (name === 'screenshot') {
          const { base64, mime, ...meta } = result as ScreenshotResult
          return { content: [{ type: 'image' as const, data: base64, mimeType: mime }, text(meta)] }
        }
        return { isError: isFailure(result), content: [text(result)] }
      } catch (err) {
        return { isError: true, content: [text({ ok: false, error: err instanceof Error ? err.message : String(err) })] }
      }
    })
  }
  return server
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]!).href
if (isMain) {
  // v2 stdio entry: one fresh McpServer per connection, 2026-07-28 per-request
  // envelopes, with the 2025-era handshake still honoured for older clients.
  serveStdio(() => createServer(), {
    onerror: (err) => log(`stdio: ${err.message}`),
  })
  log('mcp server ready on stdio (MCP 2026-07-28)')
}

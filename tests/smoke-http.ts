import { spawn } from 'node:child_process'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const PORT = Number(process.env.MC_HTTP_TEST_PORT ?? 39871)
const BASE = `http://127.0.0.1:${PORT}`

const child = spawn('pnpm', ['exec', 'tsx', 'mcp/http.ts'], {
  cwd: process.cwd(),
  env: { ...process.env, MC_HTTP_PORT: String(PORT) },
  stdio: ['ignore', 'inherit', 'inherit'],
})

let failures = 0
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ${JSON.stringify(detail).slice(0, 240)}` : ''}`,
  )
  if (!ok) failures++
}

async function waitForHealth(deadlineMs = 20000) {
  const start = Date.now()
  while (Date.now() - start < deadlineMs) {
    try {
      const res = await fetch(`${BASE}/health`)
      if (res.ok) return (await res.json()) as { ok: boolean; transport: string; protocol: string; mode: string }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('http server did not become healthy')
}

try {
  const health = await waitForHealth()
  check('health endpoint', health.ok && health.transport === 'streamable-http' && health.mode === 'stateless', health)

  // 2026-07-28 is stateless: no initialize, no Mcp-Session-Id, every request
  // carries its own protocol version and capabilities in _meta.
  async function modern(method: string, params: Record<string, unknown> = {}, name?: string) {
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(name ? { 'mcp-name': name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
    const text = await res.text()
    const body = res.headers.get('content-type')?.includes('event-stream')
      ? JSON.parse(
          text
            .split('\n')
            .find((l) => l.startsWith('data: '))
            ?.slice(6) ?? '{}',
        )
      : JSON.parse(text)
    return { status: res.status, body }
  }

  const discover = await modern('server/discover')
  check(
    'stateless server/discover (no initialize)',
    discover.status === 200 && discover.body.result?.supportedVersions?.includes('2026-07-28'),
    discover.body?.result,
  )

  const statelessList = await modern('tools/list')
  check(
    'stateless tools/list (no session)',
    statelessList.status === 200 && statelessList.body.result?.tools?.length >= 22,
    {
      status: statelessList.status,
      count: statelessList.body?.result?.tools?.length,
    },
  )

  const getMcp = await fetch(`${BASE}/mcp`)
  check('GET /mcp is gone in 2026-07-28', getMcp.status === 405, { status: getMcp.status })

  const client = new Client({ name: 'mcagents-http-smoke', version: '0.1.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)))
  check('connect over stateless streamable HTTP', true, { protocol: (client as any).protocolVersion ?? 'negotiated' })

  const tools = await client.listTools()
  const names = tools.tools.map((t) => t.name)
  check('tools/list includes mc_code', names.includes('mc_code') && names.length >= 22, { count: names.length })

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res: any = await client.callTool({ name, arguments: args })
    const text = res.content?.[0]?.text ?? ''
    let parsed: any = text
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { ok: !res.isError, parsed }
  }

  const caps = await call('mc_capabilities')
  check('mc_capabilities', caps.ok && caps.parsed.java && caps.parsed.bedrock, { java: caps.parsed?.java?.status })

  const conn = await call('mc_connect', {
    edition: 'java',
    host: '127.0.0.1',
    port: 25566,
    username: 'Http' + Math.floor(Math.random() * 10000),
  })
  check('mc_connect java', conn.ok && conn.parsed.connected, conn.parsed)

  if (process.env.MC_FIXTURE === '1') await (await import('./fixture.js')).fixture((await call('mc_observe')).parsed)
  const code = await call('mc_code', {
    code: `
      const start = await mc.java.observe()
      const w=mc.java.getWorld()
      const floor=(await mc.java.scan(5)).find(({position:{x,y,z}})=>y===Math.floor(start.position.y)-1 && Math.hypot(x+.5-start.position.x,z+.5-start.position.z)>=2 && w.getBlock(x,y,z)?.solid && !w.getBlock(x,y+1,z)?.solid && !w.getBlock(x,y+2,z)?.solid)
      if(!floor) throw new Error('no walkable destination')
      const {x,y,z}=floor.position
      const move=await mc.java.moveTo({x:x+.5,y:y+1,z:z+.5},{dig:false,range:0.45,timeoutMs:6000})
      const end = await mc.java.observe()
      const moved = Math.hypot(end.position.x - start.position.x, end.position.z - start.position.z)
      console.log('moved', moved.toFixed(2))
      return { moved, move, start: start.position, position: end.position }
    `,
  })
  check('mc_code multi-step play', code.ok && code.parsed.result.moved > 1, {
    result: code.parsed?.result,
    logs: code.parsed?.logs,
    ms: code.parsed?.ms,
  })

  const bad = await call('mc_code', { code: `throw new Error('boom')` })
  check('mc_code reports errors', !bad.ok && /boom/.test(JSON.stringify(bad.parsed)), bad.parsed)

  const infinite = await call('mc_code', { code: `while (true) {}`, timeoutMs: 600 })
  check(
    'mc_code enforces a timeout',
    !infinite.ok && /timed out/i.test(JSON.stringify(infinite.parsed)),
    infinite.parsed,
  )

  const disc = await call('mc_disconnect')
  check('mc_disconnect', disc.ok, disc.parsed)

  await client.close()
  console.log(`\n${failures === 0 ? 'MCP HTTP SMOKE OK' : `MCP HTTP SMOKE FAILED (${failures})`}`)
} catch (err) {
  console.error('MCP HTTP SMOKE ERROR', err)
  failures++
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 500))
}

process.exit(failures === 0 ? 0 : 1)

import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

const transport = new StdioClientTransport({
  command: 'pnpm',
  args: ['exec', 'tsx', 'mcp/server.ts'],
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
})
const client = new Client({ name: 'mcagents-smoke', version: '0.1.0' })
await client.connect(transport)

let failures = 0
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ${JSON.stringify(detail).slice(0, 200)}` : ''}`,
  )
  if (!ok) failures++
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const res: any = await client.callTool({ name, arguments: args })
  const text = res.content?.[0]?.text ?? ''
  let parsed: any = text
  try {
    parsed = JSON.parse(text)
  } catch {}
  return { ok: !res.isError, parsed }
}

const tools = await client.listTools()
const names = tools.tools.map((t) => t.name)
check('tools/list', names.length >= 20, { count: names.length, names })

const caps = await call('mc_capabilities')
check('mc_capabilities', caps.ok && caps.parsed.java, caps.parsed?.java?.status)

const conn = await call('mc_connect', { edition: 'java', host: '127.0.0.1', port: 25566, username: 'McpAgent' })
check('mc_connect java', conn.ok && conn.parsed.connected, conn.parsed)

const obs = await call('mc_observe')
check('mc_observe', obs.ok && obs.parsed.edition === 'java', { pos: obs.parsed?.position, health: obs.parsed?.health })

const status = await call('mc_status')
check('mc_status', status.ok && status.parsed.length === 1, status.parsed)

const other = await call('mc_connect', { edition: 'bedrock', botId: 'miner', username: 'MineTest' })
check('named Bedrock', other.ok, other.parsed)
const pair = await call('mc_code', {
  code: `return Promise.all([mc.java,mc.bot('miner')].map(async d=>[d.edition,(await d.scan(4)).length]))`,
})
check('concurrent scans', pair.ok && pair.parsed.result.every((r: any) => r[1] > 0), pair.parsed)
for (const args of [{ botId: 'miner' }, {}]) {
  const img: any = await client.callTool({
    name: 'mc_screenshot',
    arguments: { ...args, width: 200, height: 140, mode: 'first_person' },
  })
  check('mc_screenshot', img.content[0].type === 'image' && img.content[0].data.startsWith('iVBOR'), args)
  check('disconnect', (await call('mc_disconnect', args)).ok, args)
}
await client.close()
process.exit(failures ? 1 : 0)

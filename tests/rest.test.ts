/** REST contract tests. They need no Minecraft server. */
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { startServer } from './http-server.js'

const PORT = 39881
const TOKEN = 'test-token'
const auth = { authorization: `Bearer ${TOKEN}` }
let base = ''
let stop = () => {}

before(async () => {
  const server = await startServer(PORT, { MC_HTTP_TOKEN: TOKEN })
  base = server.base
  stop = server.stop
})
after(() => stop())

const get = (path: string, headers: Record<string, string> = auth) => fetch(base + path, { headers })
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
async function expectError(res: Response, status: number, pattern: RegExp) {
  const body: any = await res.json()
  assert.equal(res.status, status, JSON.stringify(body))
  assert.equal(body.ok, false)
  assert.match(body.error, pattern)
  return body
}

/** fetch() forbids setting Host, so use a raw request. */
const rawStatus = (path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) =>
    http
      .get({ host: '127.0.0.1', port: PORT, path, headers }, (res) => {
        res.resume()
        resolve(res.statusCode!)
      })
      .on('error', reject),
  )

test('MCP tools and REST actions expose the same names and input schemas', async () => {
  const client = new Client({ name: 'rest-test', version: '0' })
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } })
  await client.connect(transport)
  const { tools } = await client.listTools()
  await client.close()
  const schemas: any = await (await get('/schema')).json()
  assert.equal(tools.length, 22)
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(schemas).map((n) => `mc_${n}`).sort())
  for (const tool of tools) {
    const { $schema: _, ...mcp } = tool.inputSchema as Record<string, unknown>
    const { input } = schemas[tool.name.slice(3)]
    assert.deepEqual(mcp.properties, input.properties, tool.name)
    assert.deepEqual(mcp.required ?? [], input.required ?? [], tool.name)
  }
})

test('OpenAPI is 3.1, has unique operation ids and routes every action', async () => {
  const doc: any = await (await get('/openapi.json', {})).json()
  assert.equal(doc.openapi, '3.1.0')
  const operations = Object.values<any>(doc.paths).flatMap((p) => Object.values<any>(p))
  assert.equal(new Set(operations.map((o) => o.operationId)).size, operations.length)
  assert.equal(Object.keys(doc.paths).filter((p) => p.startsWith('/v1/actions/')).length, 22)
  const move = doc.paths['/v1/bots/{botId}/move_to'].post.requestBody.content['application/json'].schema
  assert.deepEqual(move.required, ['x', 'y', 'z'])
  assert.ok(!('botId' in move.properties) && !('edition' in move.properties))
  assert.ok(doc.paths['/v1/bots/{botId}/screenshot'].get.responses[200].content['image/png'])
})

test('/v1 and /mcp need the token; the description does not', async () => {
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }] as Record<string, string>[]) {
    const res = await get('/v1/bots', headers)
    assert.equal(res.headers.get('www-authenticate'), 'Bearer')
    await expectError(res, 401, /unauthorized/)
    assert.equal((await get('/mcp', headers)).status, 401)
  }
  assert.equal((await get('/schema', {})).status, 200)
})

test('foreign Host and Origin are refused', async () => {
  assert.equal(await rawStatus('/v1/bots', auth), 200)
  for (const path of ['/v1/bots', '/mcp', '/openapi.json'])
    assert.equal(await rawStatus(path, { ...auth, host: 'evil.example' }), 403, path)
  await expectError(await get('/v1/bots', { ...auth, origin: 'https://evil.example' }), 403, /origin/i)
})

test('reads and actions work without a player', async () => {
  assert.deepEqual(await (await get('/v1/bots')).json(), [])
  const caps: any = await (await get('/v1/capabilities')).json()
  assert.ok(caps.java && caps.bedrock && caps.education)
  assert.deepEqual(await (await post('/v1/actions/capabilities', {})).json(), caps)
  const code: any = await (await post('/v1/actions/code', { code: 'return 6 * 7' })).json()
  assert.equal(code.result, 42)
})

test('errors carry the right status', async () => {
  await expectError(await get('/v1/nope'), 404, /openapi/)
  await expectError(await get('/v1/bots/ghost'), 404, /no bot session "ghost"/)
  await expectError(await get('/v1/bots/ghost/screenshot?width=160&mode=top_down'), 404, /ghost/)
  await expectError(await post('/v1/bots/ghost/code', { code: 'return bot' }), 404, /ghost/)
  await expectError(await fetch(`${base}/v1/bots/ghost`, { method: 'DELETE', headers: auth }), 404, /ghost/)
  await expectError(await post('/v1/actions/code', { code: 'throw new Error("boom")' }), 422, /boom/)
  await expectError(await post('/v1/actions/connect', { botId: 'java', edition: 'bedrock' }), 400, /reserved/)
  await expectError(await post('/v1/bots/connect', { port: 1, username: 'Nobody' }), 502, /./)
  assert.deepEqual(await (await get('/v1/bots')).json(), [], 'a failed connect leaves no session')
  const wrongMethod = await get('/v1/actions/dig')
  assert.equal(wrongMethod.headers.get('allow'), 'POST')
  await expectError(wrongMethod, 405, /method/)
})

test('input is validated strictly', async () => {
  const missing = await expectError(await post('/v1/bots/ghost/move_to', { x: 1, y: 'two' }), 400, /invalid input/)
  assert.deepEqual(missing.issues.map((i: any) => i.path).sort(), ['y', 'z'])
  await expectError(await post('/v1/bots/ghost/move_to', { x: 1, y: 2, z: 3, botId: 'other' }), 400, /invalid/)
  await expectError(await post('/v1/bots/ghost/chat', { message: '/op me' }), 400, /invalid/)
  await expectError(await post('/v1/bots/ghost/use', { x: 1 }), 400, /together/)
  for (const query of ['width=wide', 'width=159', 'width=961', 'height=119', 'height=541'])
    await expectError(await get(`/v1/bots/ghost/screenshot?${query}`), 400, /invalid/)
  await expectError(await post('/v1/bots/ghost/dig', '{'), 400, /JSON/)
  await expectError(await post('/v1/bots/ghost/dig', '{}', { 'content-type': 'text/plain' }), 415, /application\/json/)
  await expectError(await post('/v1/actions/code', { code: 'x'.repeat(1_000_001) }), 413, /exceeds/)
})

test('a malformed request target does not take the server down', async () => {
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(PORT, '127.0.0.1', () =>
      socket.write('GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'),
    )
    let data = ''
    socket.on('data', (chunk) => (data += chunk))
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
  })
  assert.match(reply, /^HTTP\/1\.1 400/)
  assert.equal((await get('/health')).status, 200)
})

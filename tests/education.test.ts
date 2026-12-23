import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { EducationAuth } from '../education/auth.js'
import {
  EDUCATION_VERSION_TABLE,
  resolveEducationVersion,
  isEduBlockOrItem,
  parseNpcDialoguePacket,
} from '../education/versions.js'
import { parseJoinCode, encodeJoinCodeId, resolveEducationJoinCode } from '../education/signaling.js'
import { EducationWsBridge, EDU_WS_EVENTS } from '../education/ws-bridge.js'
import { createRequire } from 'node:module'

test('Education pins match installed protocol data and NPC close clears state', () => {
  const versions = createRequire(import.meta.url)('bedrock-protocol/src/options.js').Versions
  for (const v of Object.values(EDUCATION_VERSION_TABLE)) {
    assert.equal(resolveEducationVersion(v.eduRelease).protocolNumber, versions[v.bedrockProtocolVersion])
  }
  assert.ok(isEduBlockOrItem('minecraft:compound_creator'))
  assert.equal(parseNpcDialoguePacket({ action_type: 'close' }), null)
})
test('offline, simulated device flow, exchange, cache and refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edu-test-'))
  const cachePath = join(dir, 'cache')
  try {
    const requests: string[] = []
    const auth = new EducationAuth({
      cachePath,
      offline: false,
      clientId: 'fixture',
      serviceEndpoint: 'https://example.invalid/token',
      fetchImpl: async (url, opts) => {
        requests.push(String(opts?.body))
        if (String(url).endsWith('devicecode')) return Response.json({ device_code: 'test', user_code: 'test' })
        if (String(url).includes('example.invalid')) return Response.json({ token: 'fixture' })
        return Response.json({ access_token: 'fixture', refresh_token: 'fixture' })
      },
    })
    assert.equal((await new EducationAuth().authenticate('local')).mode, 'offline')
    assert.equal((await auth.authenticate('student')).serviceTokenVerified, true)
    assert.equal((await stat(cachePath)).mode & 0o777, 0o600)
    await auth.authenticate('student')
    assert.equal(requests.length, 3)
    await auth.saveCache({ ...(await auth.loadCache())!, expiresAt: 1 })
    await auth.authenticate('student')
    assert.ok(requests.some((s) => s.includes('grant_type=refresh_token')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
test('picture codec, LAN mapping and simulated discovery', async () => {
  const code = parseJoinCode('panda cake apple agent')
  assert.deepEqual(encodeJoinCodeId(code.numericId), code)
  assert.throws(() => parseJoinCode('apple'))
  const local = await resolveEducationJoinCode(code.canonical, {
    localOverrides: { [code.canonical]: { host: 'localhost', port: 19132 } },
  })
  assert.equal(local.source, 'local_override')
  const cloud = await resolveEducationJoinCode(code.canonical, {
    accessToken: 'fixture',
    discoveryEndpoint: 'https://example.invalid',
    fetchImpl: async () => Response.json({ host: 'localhost', networkId: '123' }),
  })
  assert.equal(cloud.nethernetNetworkId, '123')
})
test(
  'loopback Agent WebSocket, subscriptions, correlated replies, errors, events and PNG',
  { timeout: 8000 },
  async () => {
    const bridge = new EducationWsBridge()
    const { port } = await bridge.startListening()
    const socket = new WebSocket('ws://127.0.0.1:' + port)
    const events = new Set<string>()
    socket.on('message', (raw: Buffer) => {
      const { header, body } = JSON.parse(raw.toString())
      if (header.messagePurpose === 'subscribe') {
        events.add(body.eventName)
        return
      }
      socket.send(
        JSON.stringify({
          header: { messagePurpose: 'commandResponse', requestId: header.requestId },
          body: { statusCode: body.commandLine === 'reject' ? -1 : 0 },
        }),
      )
    })
    try {
      await once(socket, 'open')
      await bridge.waitForClient()
      const emit = (eventName: string, body: unknown) =>
        socket.send(JSON.stringify({ header: { messagePurpose: 'event', eventName }, body }))
      const position = { x: 0, y: 1, z: 0 }
      let chat = ''
      bridge.onChat((m) => (chat = m.message))
      emit('PlayerMessage', { message: 'hello' })
      emit('BlockPlaced', { position, block: { name: 'stone' } })
      assert.ok((await bridge.jump()).ok)
      assert.equal(chat, 'hello')
      assert.deepEqual(events, new Set(EDU_WS_EVENTS))
      assert.equal(bridge.getWorld().getBlock(0, 1, 0)?.name, 'stone')
      emit('BlockBroken', { position })
      await assert.rejects(bridge.sendCommand('reject'))
      assert.equal(bridge.getWorld().getBlock(0, 1, 0)?.name, 'air')
      assert.match((await bridge.screenshot({ mode: 'top_down', width: 96, height: 96 })).base64, /^iVBOR/)
    } finally {
      socket.terminate()
      await bridge.disconnect()
    }
  },
)

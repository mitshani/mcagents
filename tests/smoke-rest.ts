/** Drives live players over REST only. Needs offline loopback servers: Java on 25566, Bedrock on 19132. */
import { startServer } from './http-server.js'

const { base, stop } = await startServer(39882)
let failures = 0
function check(name: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++
  console.log(ok ? 'PASS' : 'FAIL', name, JSON.stringify(detail)?.slice(0, 300) ?? '')
}
async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { accept: 'application/json', ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as any }
}

const players = [
  { edition: 'java', botId: 'rest-java', port: 25566, username: 'RestJava' },
  { edition: 'bedrock', botId: 'rest-bedrock', port: 19132, username: 'RestBedrock' },
  { edition: 'education', botId: 'rest-edu', port: 19132, username: 'RestEdu', educationMode: 'direct', version: '1.26.60' },
]
try {
  for (const player of players) {
    const { edition } = player
    const bot = `/v1/bots/${player.botId}`
    const connected = await call('POST', '/v1/bots/connect', player)
    check(`${edition} connect`, connected.status === 201 && connected.body.connected, connected)
    if (connected.status !== 201) continue
    check(`${edition} duplicate botId`, (await call('POST', '/v1/bots/connect', player)).status === 409)

    const seen = await call('GET', bot)
    check(`${edition} observe`, seen.body.edition === edition && seen.body.connected, seen.body.position)
    const scan = await call('POST', `${bot}/scan`, { radius: 4 })
    check(`${edition} scan`, scan.status === 200 && scan.body.length > 0, scan.body.length)

    const png = await fetch(`${base}${bot}/screenshot?mode=first_person&width=200&height=140`)
    const bytes = Buffer.from(await png.arrayBuffer())
    check(
      `${edition} screenshot as PNG`,
      png.headers.get('content-type') === 'image/png' &&
        bytes.subarray(1, 4).toString() === 'PNG' &&
        bytes.readUInt32BE(16) === 200 &&
        bytes.readUInt32BE(20) === 140,
      bytes.length,
    )
    const shot = await call('GET', `${bot}/screenshot?mode=top_down`)
    check(`${edition} screenshot as JSON`, shot.body.mime === 'image/png' && shot.body.base64.startsWith('iVBOR'))

    const target = await call('POST', `${bot}/code`, {
      code: `
        const { position: p } = await bot.observe(), world = bot.getWorld()
        const clear = (x, y, z) => !world.getBlock(x, y, z)?.solid
        const floor = (await bot.scan(4)).find(({ position: b }) => b.y === Math.floor(p.y) - 1 &&
          Math.hypot(b.x + 0.5 - p.x, b.z + 0.5 - p.z) >= 1.5 && world.getBlock(b.x, b.y, b.z)?.solid &&
          clear(b.x, b.y + 1, b.z) && clear(b.x, b.y + 2, b.z))
        return floor && { x: floor.position.x + 0.5, y: floor.position.y + 1, z: floor.position.z + 0.5 }`,
    })
    check(`${edition} code with the bot global`, Boolean(target.body.result), target.body)
    if (target.body.result) {
      const goal = target.body.result
      const move = await call('POST', `${bot}/move_to`, { ...goal, dig: false, range: 0.45, timeoutMs: 8000 })
      const { position } = (await call('GET', bot)).body
      const distance = Math.hypot(position.x - goal.x, position.z - goal.z)
      check(`${edition} move_to`, move.status === 200 && distance < 1, { status: move.status, distance, body: move.body })
    }
    const missing = await call('POST', `${bot}/equip`, { item: 'elytra' })
    check(`${edition} failed action is 422`, missing.status === 422 && missing.body.ok === false, missing.body)
  }
  const list = await call('GET', '/v1/bots')
  check('three editions at once', list.body.length === 3 && list.body.every((b: any) => b.connected), list.body)
  for (const { botId, edition } of players)
    check(`${edition} delete`, (await call('DELETE', `/v1/bots/${botId}`)).status === 200)
  check('no players left', (await call('GET', '/v1/bots')).body.length === 0)
} catch (err) {
  failures++
  console.error('FAIL', err)
} finally {
  stop()
}
console.log(failures ? `REST LIVE FAILED (${failures})` : 'REST LIVE OK')
process.exit(failures ? 1 : 0)

import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { WebSocketServer, type WebSocket } from 'ws'
import { renderVoxelScreenshot } from '../render/screenshot.js'
import type {
  ActionResult,
  BlockPos,
  ConnectOptions,
  InventorySlot,
  MoveOptions,
  NearbyBlock,
  Observation,
  PlayerDriver,
  ScreenshotOptions,
  ScreenshotResult,
  Vec3,
  VoxelBlock,
  VoxelWorld,
} from '../core/types.js'

/**
 * Official Minecraft Education `/connect` (`/wsserver`) WebSocket Bridge implementing `PlayerDriver`.
 *
 * In Minecraft Education Edition, running `/connect ws://127.0.0.1:19131` inside a world
 * connects the game client to this WebSocket server. From there, we can:
 * - Drive the in-game Education Agent mob (`agent move`, `turn`, `destroy`, `place`, `attack`,
 *   `collect`, `detect`, `inspect`, `transfer`, `drop`, `tptoplayer`, `create`)
 * - Execute player/world queries (`querytarget @s`, `testforblock`, `say`)
 * - Subscribe to real-time world events (`PlayerMessage`, `BlockPlaced`, `BlockBroken`,
 *   `PlayerTravelled`, `ItemCrafted`, `MobKilled`, `AgentCommand`)
 * - Maintain a local voxel map updated from `agent inspect` and `BlockPlaced`/`BlockBroken`
 *   events so `scan` and `mc_screenshot` work seamlessly!
 */

export const EDU_WS_EVENTS = [
  'PlayerMessage',
  'BlockPlaced',
  'BlockBroken',
  'PlayerTravelled',
  'ItemCrafted',
  'MobKilled',
  'AgentCommand',
] as const

export type EduWsEventName = (typeof EDU_WS_EVENTS)[number]

interface PendingCmd {
  resolve: (body: any) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

class WsVoxelWorld implements VoxelWorld {
  private readonly blocks = new Map<string, VoxelBlock>()

  set(x: number, y: number, z: number, name: string): void {
    const short = name.replace(/^minecraft:/, '').toLowerCase()
    const isAir = short === 'air' || short === 'cave_air'
    const liquid = short === 'water' || short === 'lava'
    this.blocks.set(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`, {
      name: short,
      stateId: 0,
      solid: !isAir && !liquid,
      transparent: isAir || liquid,
      liquid,
      climbable: short === 'ladder',
      diggable: !isAir && !liquid && short !== 'bedrock',
      hardness: isAir ? -1 : 1,
      material: 'default',
      boundingBox: isAir || liquid ? 'empty' : 'block',
    })
  }

  getBlock(x: number, y: number, z: number): VoxelBlock | null {
    return this.blocks.get(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`) ?? null
  }

  isLoaded(): boolean {
    return this.blocks.size > 0
  }

  getLoadedChunkCount(): number {
    const chunks = new Set<string>()
    for (const k of this.blocks.keys()) {
      const [x, , z] = k.split(',').map(Number)
      chunks.add(`${Math.floor(x! / 16)},${Math.floor(z! / 16)}`)
    }
    return chunks.size
  }

  entries(): Array<{ position: BlockPos; block: VoxelBlock }> {
    const out: Array<{ position: BlockPos; block: VoxelBlock }> = []
    for (const [k, block] of this.blocks) {
      const [x, y, z] = k.split(',').map(Number)
      out.push({ position: { x: x!, y: y!, z: z! }, block })
    }
    return out
  }
}

export class EducationWsBridge implements PlayerDriver {
  readonly edition = 'education' as const
  username = 'EduAgent'

  private wss: WebSocketServer | null = null
  private socket: WebSocket | null = null
  private pending = new Map<string, PendingCmd>()
  private events = new EventEmitter()
  readonly world = new WsVoxelWorld()

  private agentPos: Vec3 = { x: 0, y: 64, z: 0 }
  private agentFacing = 0 // 0=+Z (south), 90=-X (west), 180=-Z (north), -90=+X (east)
  private playerPos: Vec3 = { x: 0, y: 64, z: 0 }
  private agentInventory: InventorySlot[] = []
  private subscribedEvents = new Set<string>()
  private listenPort = 0

  constructor(private readonly log: (msg: string) => void = () => {}) {}

  get port(): number {
    return this.listenPort
  }

  isConnected(): boolean {
    return Boolean(this.socket && this.socket.readyState === 1)
  }

  getWorld(): VoxelWorld {
    return this.world
  }

  /** Start the WebSocket server and wait for Minecraft Education to `/connect`. */
  async connect(opts: ConnectOptions): Promise<void> {
    this.username = opts.username
    await this.startListening(opts.wsHost ?? '127.0.0.1', opts.wsPort ?? opts.port ?? 19131)
    try {
      await this.waitForClient(opts.timeoutMs ?? 30000)
    } catch (err) {
      await this.disconnect()
      throw err
    }
  }

  /** Start listening immediately without blocking on a client connection (useful for tests/MCP startup). */
  async startListening(host = '127.0.0.1', port = 0): Promise<{ host: string; port: number; connectCommand: string }> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host,
        port,
        maxPayload: 1048576,
        verifyClient: (info: { origin: string }) => !info.origin,
      })
      this.wss = wss
      wss.on('error', reject)
      wss.on('connection', (ws) => {
        if (this.socket) {
          ws.terminate()
          return
        }
        this.socket = ws
        ws.on('error', () => ws.terminate())
        ws.on('message', (data) => this.handleMessage(data.toString('utf8')))
        ws.on('close', () => {
          if (this.socket !== ws) return
          this.socket = null
          for (const req of this.pending.values()) {
            clearTimeout(req.timer)
            req.reject(new Error('socket closed'))
          }
          this.pending.clear()
        })
        for (const ev of EDU_WS_EVENTS) this.subscribe(ev)
        this.events.emit('ws_client_connected')
      })
      wss.on('listening', () => {
        const addr = wss.address()
        const actualPort = typeof addr === 'object' && addr ? addr.port : port
        this.listenPort = actualPort
        this.log('Education listening on ' + host + ':' + actualPort)
        resolve({ host, port: actualPort, connectCommand: `/connect ws://${host}:${actualPort}` })
      })
    })
  }

  async waitForClient(timeoutMs = 15000): Promise<void> {
    if (this.isConnected()) return
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Education WS client connect timeout')), timeoutMs)
      this.events.once('ws_client_connected', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }

  async disconnect(): Promise<void> {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('disconnected'))
      this.pending.delete(id)
    }
    this.socket?.terminate()
    this.socket = null
    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()))
      this.wss = null
    }
  }

  subscribe(eventName: EduWsEventName | string): void {
    if (!this.isConnected()) return
    this.subscribedEvents.add(eventName)
    this.socket!.send(
      JSON.stringify({
        header: {
          version: 1,
          requestId: randomUUID(),
          messagePurpose: 'subscribe',
          messageType: 'commandRequest',
        },
        body: { eventName },
      }),
    )
  }

  sendCommand(commandLine: string, timeoutMs = 5000): Promise<any> {
    if (!this.isConnected()) return Promise.reject(new Error('no Education WebSocket client connected'))
    const requestId = randomUUID()
    const clean = commandLine.replace(/^\//, '')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`Education WS command "${clean}" timed out`))
      }, timeoutMs)

      this.pending.set(requestId, { resolve, reject, timer })
      this.socket!.send(
        JSON.stringify({
          header: {
            version: 1,
            requestId,
            messagePurpose: 'commandRequest',
            messageType: 'commandRequest',
          },
          body: {
            version: 1,
            commandLine: clean,
            origin: { type: 'player' },
          },
        }),
      )
    })
  }

  private handleMessage(raw: string): void {
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    const purpose = msg?.header?.messagePurpose
    const reqId = msg?.header?.requestId

    if (purpose === 'commandResponse' && reqId && this.pending.has(reqId)) {
      const p = this.pending.get(reqId)!
      clearTimeout(p.timer)
      this.pending.delete(reqId)
      if (typeof msg.body?.statusCode === 'number' && msg.body.statusCode < 0) {
        p.reject(new Error(msg.body?.statusMessage ?? `command failed (${msg.body.statusCode})`))
      } else {
        p.resolve(msg.body ?? {})
      }
      return
    }

    if (purpose === 'event') {
      const eventName = msg?.header?.eventName ?? msg?.body?.eventName
      const body = msg?.body ?? {}
      this.events.emit('world_event', { eventName, body })

      if (eventName === 'PlayerMessage') {
        this.events.emit('chat', {
          username: body.sender ?? body.properties?.Sender ?? 'player',
          message: body.message ?? body.properties?.Message ?? '',
        })
      } else if (eventName === 'BlockPlaced') {
        const pos = body.position ?? body.block?.position
        const name = body.block?.id ?? body.block?.name ?? body.properties?.Block
        if (pos && name) this.world.set(pos.x, pos.y, pos.z, String(name))
      } else if (eventName === 'BlockBroken') {
        const pos = body.position ?? body.block?.position
        if (pos) this.world.set(pos.x, pos.y, pos.z, 'air')
      } else if (eventName === 'PlayerTravelled') {
        const pos = body.player?.position
        if (pos) this.playerPos = { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) }
      }
    }
  }

  private async runAction<T>(action: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
    const started = Date.now()
    try {
      const detail = await fn()
      return { ok: true, action, edition: 'education', detail, ms: Date.now() - started }
    } catch (err) {
      return {
        ok: false,
        action,
        edition: 'education',
        error: err instanceof Error ? err.message : String(err),
        ms: Date.now() - started,
      }
    }
  }

  async observe(): Promise<Observation> {
    if (!this.isConnected()) throw new Error('Education WS bridge not connected')
    try {
      const posRes = await this.sendCommand('agent getposition', 2000)
      if (posRes?.position) {
        this.agentPos = { x: Number(posRes.position.x), y: Number(posRes.position.y), z: Number(posRes.position.z) }
      }
    } catch {}

    return {
      edition: 'education',
      username: this.username,
      connected: true,
      dimension: 'overworld',
      gamemode: 'education',
      position: { ...this.agentPos },
      yaw: this.agentFacing,
      pitch: 0,

      loadedChunks: this.world.getLoadedChunkCount(),
      inventory: this.agentInventory,
      heldItem: this.agentInventory[0] ?? null,
      players: [
        {
          username: 'HostPlayer',
          position: { ...this.playerPos },
          distance: Math.hypot(
            this.playerPos.x - this.agentPos.x,
            this.playerPos.y - this.agentPos.y,
            this.playerPos.z - this.agentPos.z,
          ),
        },
      ],
      entities: [],
      eduFeatures: {
        enabled: true,

        agentPosition: { ...this.agentPos },
      },
    }
  }

  private async stepDirection(dir: 'forward' | 'back' | 'left' | 'right' | 'up' | 'down'): Promise<void> {
    await this.sendCommand(`agent move ${dir}`)
    if (dir === 'up') this.agentPos.y += 1
    else if (dir === 'down') this.agentPos.y -= 1
    else if (dir === 'forward') {
      const rad = (this.agentFacing * Math.PI) / 180
      this.agentPos.x += Math.round(-Math.sin(rad))
      this.agentPos.z += Math.round(Math.cos(rad))
    }
  }

  private async faceYaw(targetYaw: number): Promise<void> {
    const norm = (a: number) => (((Math.round(a / 90) * 90) % 360) + 360) % 360
    let cur = norm(this.agentFacing)
    const dst = norm(targetYaw)
    while (cur !== dst) {
      await this.sendCommand('agent turn right')
      cur = (cur + 90) % 360
    }
    this.agentFacing = dst
  }

  moveTo(target: Vec3, opts: MoveOptions = {}) {
    return this.runAction('moveTo', async () => {
      const dx = Math.round(target.x - this.agentPos.x)
      const dy = Math.round(target.y - this.agentPos.y)
      const dz = Math.round(target.z - this.agentPos.z)
      const maxSteps = Math.min(opts.timeoutMs ? Math.floor(opts.timeoutMs / 100) : 100, 128)
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > maxSteps) throw new Error('target exceeds movement budget')
      let steps = 0

      for (let i = 0; i < Math.abs(dy) && steps < maxSteps; i++, steps++) {
        await this.stepDirection(dy > 0 ? 'up' : 'down')
      }
      if (dx !== 0) {
        await this.faceYaw(dx > 0 ? 270 : 90)
        for (let i = 0; i < Math.abs(dx) && steps < maxSteps; i++, steps++) {
          await this.stepDirection('forward')
        }
      }
      if (dz !== 0) {
        await this.faceYaw(dz > 0 ? 0 : 180)
        for (let i = 0; i < Math.abs(dz) && steps < maxSteps; i++, steps++) {
          await this.stepDirection('forward')
        }
      }
      return { position: { ...this.agentPos }, steps, via: 'edu_ws:agent_move' }
    })
  }

  look(yaw: number, pitch: number) {
    return this.runAction('look', async () => {
      await this.faceYaw(yaw)
      return { yaw: this.agentFacing, pitch }
    })
  }

  lookAt(target: Vec3) {
    return this.runAction('lookAt', async () => {
      const yaw = (Math.atan2(-(target.x - this.agentPos.x), target.z - this.agentPos.z) * 180) / Math.PI
      await this.faceYaw(yaw)
      return { yaw: this.agentFacing, pitch: 0 }
    })
  }

  jump() {
    return this.runAction('jump', async () => {
      await this.stepDirection('up')
      return { jumped: true, position: { ...this.agentPos } }
    })
  }

  sneak(on: boolean) {
    return this.runAction('sneak', async () => {
      throw new Error('Agent does not sneak')
    })
  }

  private directionTo(pos: BlockPos): 'forward' | 'up' | 'down' {
    if (Math.abs(pos.x - this.agentPos.x) + Math.abs(pos.y - this.agentPos.y) + Math.abs(pos.z - this.agentPos.z) !== 1)
      throw new Error('Agent target must be adjacent')
    if (pos.y > this.agentPos.y) return 'up'
    if (pos.y < this.agentPos.y) return 'down'
    return 'forward'
  }

  dig(position: BlockPos) {
    return this.runAction('dig', async () => {
      const dir = this.directionTo(position)
      if (dir === 'forward') {
        const yaw = (Math.atan2(-(position.x - this.agentPos.x), position.z - this.agentPos.z) * 180) / Math.PI
        await this.faceYaw(yaw)
      }
      await this.sendCommand(`agent destroy ${dir}`)
      await this.sendCommand('agent collect all').catch(() => {})

      return {
        position,
        direction: dir,
        via: 'edu_ws:agent_destroy',
        verified: this.world.getBlock(position.x, position.y, position.z)?.name === 'air',
      }
    })
  }

  place(blockName: string, position: BlockPos) {
    return this.runAction('place', async () => {
      const dir = this.directionTo(position)
      if (dir === 'forward') {
        const yaw = (Math.atan2(-(position.x - this.agentPos.x), position.z - this.agentPos.z) * 180) / Math.PI
        await this.faceYaw(yaw)
      }
      const slot = await this.findItem(blockName)
      await this.sendCommand(`agent place ${slot} ${dir}`)

      return {
        block: blockName,
        position,
        direction: dir,
        via: 'edu_ws:agent_place',
        verified: this.world.getBlock(position.x, position.y, position.z)?.name === blockName,
      }
    })
  }

  use() {
    return this.runAction('use', async () => {
      await this.sendCommand('agent interact forward')
      return { used: true, via: 'edu_ws:agent_interact' }
    })
  }

  useOn(position: BlockPos) {
    return this.runAction('useOn', async () => {
      const dir = this.directionTo(position)
      await this.sendCommand(`agent interact ${dir}`)
      return { position, via: 'edu_ws:agent_interact' }
    })
  }

  attack(entityId: string | number) {
    return this.runAction('attack', async () => {
      await this.sendCommand('agent attack forward')
      return { entityId, via: 'edu_ws:agent_attack' }
    })
  }

  private async findItem(name: string) {
    for (let slot = 1; slot <= 27; slot++) {
      const detail = await this.sendCommand('agent getitemdetail ' + slot)
      const id = detail.item?.name ?? detail.itemName ?? detail.name
      if (typeof id === 'string' && id.replace(/^minecraft:/, '') === name.replace(/^minecraft:/, '')) return slot
    }
    throw new Error('Agent item unavailable: ' + name)
  }

  equip(itemName: string) {
    return this.runAction('equip', async () => {
      throw new Error('Agent has no hand equipment. Place or drop an item by name.')
    })
  }

  drop(itemName: string, count = 1) {
    return this.runAction('drop', async () => {
      await this.sendCommand(`agent drop ${await this.findItem(itemName)} ${count} forward`)
      return { item: itemName, count, via: 'edu_ws:agent_drop' }
    })
  }

  craft(itemName: string, count: number) {
    return this.runAction('craft', async () => {
      throw new Error(
        `Education /connect Agent mob cannot craft "${itemName}" x${count} directly; use direct/join_code protocol mode for full survival crafting`,
      )
    })
  }

  eat() {
    return this.runAction('eat', async () => {
      throw new Error('Education /connect Agent mob does not eat; use direct/join_code protocol mode')
    })
  }

  sleep() {
    return this.runAction('sleep', async () => {
      throw new Error('Education /connect Agent mob cannot sleep in beds; use direct/join_code protocol mode')
    })
  }

  respawn() {
    return this.runAction('respawn', async () => {
      throw new Error('Agent has no survival respawn action')
    })
  }

  chat(message: string) {
    return this.runAction('chat', async () => {
      await this.sendCommand(`say ${message}`)
      return { message, via: 'edu_ws:say' }
    })
  }

  async scan(radius: number, filter?: string[]): Promise<NearbyBlock[]> {
    // Inspect forward, up and down, then merge cached event data.
    const dirs: Array<[string, Vec3]> = [
      [
        'forward',
        {
          x: Math.round(-Math.sin((this.agentFacing * Math.PI) / 180)),
          y: 0,
          z: Math.round(Math.cos((this.agentFacing * Math.PI) / 180)),
        },
      ],
      ['up', { x: 0, y: 1, z: 0 }],
      ['down', { x: 0, y: -1, z: 0 }],
    ]
    for (const [d, off] of dirs) {
      try {
        const res = await this.sendCommand(`agent inspect ${d}`, 1200)
        if (res?.block?.id) {
          this.world.set(this.agentPos.x + off.x, this.agentPos.y + off.y, this.agentPos.z + off.z, res.block.id)
        }
      } catch {}
    }

    const normFilter = filter?.map((f) => f.replace(/^minecraft:/, '').toLowerCase())
    const out: NearbyBlock[] = []
    for (const { position, block } of this.world.entries()) {
      if (block.name === 'air') continue
      const d = Math.hypot(position.x - this.agentPos.x, position.y - this.agentPos.y, position.z - this.agentPos.z)
      if (d > radius) continue
      if (normFilter?.length && !normFilter.some((f) => block.name.includes(f))) continue
      out.push({ position, name: block.name, distance: Math.round(d * 100) / 100 })
    }
    return out.sort((a, b) => a.distance - b.distance).slice(0, 200)
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const obs = await this.observe()
    return renderVoxelScreenshot(this.world, obs, opts)
  }

  onChat(fn: (m: { username: string; message: string }) => void): void {
    this.events.on('chat', fn)
  }

  onWorldEvent(fn: (ev: { eventName: string; body: any }) => void): void {
    this.events.on('world_event', fn)
  }

  getSubscribedEvents(): string[] {
    return [...this.subscribedEvents]
  }
}

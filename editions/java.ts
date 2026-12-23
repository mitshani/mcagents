import { EventEmitter } from 'node:events'
import mineflayer, { type Bot } from 'mineflayer'
import pathfinderModule from 'mineflayer-pathfinder'
const { pathfinder, Movements, goals } = pathfinderModule as any
import { Vec3 } from 'vec3'
import { renderVoxelScreenshot } from '../render/screenshot.js'
import type {
  ActionResult,
  BlockPos,
  ConnectOptions,
  ContainerState,
  InventorySlot,
  MoveOptions,
  NearbyBlock,
  Observation,
  PlayerDriver,
  ScreenshotOptions,
  ScreenshotResult,
  Vec3 as V3,
  VoxelBlock,
  VoxelWorld,
} from '../core/types.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const HOSTILE_MOBS =
  /zombie|skeleton|creeper|spider|enderman|witch|pillager|vindicator|evoker|ravager|blaze|ghast|hoglin|piglin_brute|wither|warden|phantom|drowned|husk|stray|slime|magma_cube|silverfish|shulker|guardian/i
const FOOD_ORDER = [
  'enchanted_golden_apple',
  'golden_carrot',
  'cooked_beef',
  'cooked_porkchop',
  'golden_apple',
  'cooked_mutton',
  'cooked_salmon',
  'baked_potato',
  'bread',
  'cooked_chicken',
  'cooked_cod',
  'cooked_rabbit',
  'pumpkin_pie',
  'apple',
  'carrot',
  'melon_slice',
  'sweet_berries',
  'dried_kelp',
  'cookie',
]

function toVec3(v: V3 | BlockPos): Vec3 {
  return new Vec3(v.x, v.y, v.z)
}

/** Sequential action queue: agents fire actions faster than Minecraft allows. */
class Queue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.catch(() => undefined)
    return next
  }
}

class JavaVoxelWorld implements VoxelWorld {
  constructor(private readonly bot: Bot) {}

  getBlock(x: number, y: number, z: number): VoxelBlock | null {
    const b = this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(y), Math.floor(z)))
    if (!b) return null
    const liquid = b.name === 'water' || b.name === 'lava'
    const climbable = b.name === 'ladder' || b.name === 'vine' || b.name === 'scaffolding'
    const solid = b.boundingBox === 'block' && !liquid
    return {
      name: b.name,
      stateId: b.stateId ?? 0,
      solid,
      transparent: Boolean(b.transparent),
      liquid,
      climbable,
      diggable: Boolean(b.diggable),
      hardness: typeof b.hardness === 'number' ? b.hardness : 1,
      material: b.material ?? 'default',
      boundingBox: solid ? 'block' : 'empty',
    }
  }

  isLoaded(x: number, z: number): boolean {
    return this.bot.blockAt(new Vec3(Math.floor(x), 0, Math.floor(z))) !== null
  }

  getLoadedChunkCount(): number {
    const cols = this.bot.world.getColumns()
    return cols ? Object.keys(cols).length : 0
  }
}

export class JavaPlayer implements PlayerDriver {
  readonly edition = 'java' as const
  username = 'Agent'
  bot: Bot | null = null
  private queue = new Queue()
  private events = new EventEmitter()
  private voxelWorld: JavaVoxelWorld | null = null
  private activeWindow: any = null

  constructor(private readonly log: (msg: string) => void = () => {}) {}

  isConnected(): boolean {
    return Boolean(this.bot?.entity)
  }

  getWorld(): VoxelWorld | null {
    return this.voxelWorld
  }

  async connect(opts: ConnectOptions): Promise<void> {
    this.username = opts.username
    const bot = mineflayer.createBot({
      host: opts.host,
      port: opts.port,
      username: opts.username,
      auth: opts.offline === false ? 'microsoft' : 'offline',
      version: opts.version,
      hideErrors: false,
    })
    this.bot = bot
    this.voxelWorld = new JavaVoxelWorld(bot)
    bot.loadPlugin(pathfinder)

    bot.on('kicked', (reason) => this.log(`kicked: ${JSON.stringify(reason)}`))
    bot.on('error', (err) => this.log(`error: ${err.message}`))
    bot.on('death', () => this.log('died'))
    bot.on('chat', (username, message) => {
      if (username !== bot.username) this.events.emit('chat', { username, message })
    })

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('spawn timeout')), opts.timeoutMs ?? 30000)
      bot.once('spawn', () => {
        clearTimeout(timer)
        const movements = new Movements(bot)
        movements.canDig = true
        movements.allowParkour = true
        movements.canOpenDoors = true
        bot.pathfinder.setMovements(movements)
        withTimeout(bot.waitForChunksToLoad(), 12000, 'spawn terrain timeout').then(resolve, reject)
      })
      bot.once('end', () => {
        clearTimeout(timer)
        reject(new Error('connection ended before spawn'))
      })
      bot.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })
  }

  async disconnect(): Promise<void> {
    if (this.activeWindow) {
      try {
        this.bot?.closeWindow(this.activeWindow)
      } catch {}
      this.activeWindow = null
    }
    const bot = this.bot
    if (!bot) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 400)
      bot.once('end', () => {
        clearTimeout(timer)
        resolve()
      })
      bot.quit('agent requested disconnect')
    })
    this.bot = null
    this.voxelWorld = null
  }

  private require(): Bot {
    if (!this.bot?.entity) throw new Error('java player is not connected')
    return this.bot
  }

  private result<T>(action: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
    return this.queue.run(async () => {
      const started = Date.now()
      try {
        const detail = await fn()
        return { ok: true, action, edition: 'java', detail, ms: Date.now() - started }
      } catch (err) {
        return {
          ok: false,
          action,
          edition: 'java',
          error: err instanceof Error ? err.message : String(err),
          ms: Date.now() - started,
        }
      }
    })
  }

  async observe(): Promise<Observation> {
    const bot = this.require()
    const pos = bot.entity.position
    const players = Object.values(bot.players)
      .filter((p) => p.username !== bot.username && p.entity)
      .map((p) => ({
        username: p.username,
        uuid: p.uuid,
        entityId: p.entity!.id,
        position: vec(p.entity!.position),
        distance: round(p.entity!.position.distanceTo(pos)),
        gamemode: String(p.gamemode ?? ''),
      }))
    const entities = Object.values(bot.entities)
      .filter((e) => e !== bot.entity && e.position.distanceTo(pos) < 48)
      .map((e) => {
        const name = e.name ?? e.username ?? e.displayName ?? 'unknown'
        return {
          id: e.id,
          name,
          type: e.type,
          position: vec(e.position),
          velocity: e.velocity ? vec(e.velocity) : undefined,
          distance: round(e.position.distanceTo(pos)),
          hostile: e.type === 'hostile' || HOSTILE_MOBS.test(name),
        }
      })
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 40)

    const offhandSlot = bot.inventory.slots[45]
    const armorSlots = [5, 6, 7, 8]
      .map((s) => bot.inventory.slots[s])
      .filter(Boolean)
      .map(invSlot)

    return {
      edition: 'java',
      username: bot.username,
      connected: true,
      dimension: bot.game.dimension ?? 'overworld',
      gamemode: bot.game.gameMode,
      position: vec(pos),
      yaw: round(bot.entity.yaw),
      pitch: round(bot.entity.pitch),
      velocity: vec(bot.entity.velocity),
      onGround: bot.entity.onGround,
      health: round(bot.health),
      food: round(bot.food),
      saturation: round(bot.foodSaturation),
      experience: { level: bot.experience.level, points: bot.experience.points },
      time: { timeOfDay: bot.time.timeOfDay, day: bot.time.day },
      weather: bot.thunderState > 0 ? 'thunder' : bot.isRaining ? 'rain' : 'clear',
      loadedChunks: this.voxelWorld?.getLoadedChunkCount() ?? 0,
      inventory: bot.inventory.items().map(invSlot),
      heldItem: bot.heldItem ? invSlot(bot.heldItem) : null,
      armor: armorSlots,
      offhand: offhandSlot ? invSlot(offhandSlot) : null,
      players,
      entities,
      effects: Object.values(bot.entity.effects ?? {}).map((e: any) => ({
        name: e.name ?? String(e.id),
        amplifier: e.amplifier,
        duration: e.duration,
      })),
    }
  }

  moveTo(target: V3, opts: MoveOptions = {}) {
    return this.result('moveTo', async () => {
      const bot = this.require()
      const movements = new Movements(bot)
      movements.canDig = opts.dig ?? true
      movements.allow1by1towers = opts.place ?? false
      movements.allowSprinting = opts.sprint ?? true
      movements.allowParkour = true
      movements.canOpenDoors = true
      bot.pathfinder.setMovements(movements)
      const goal = new goals.GoalNear(target.x, target.y, target.z, opts.range ?? 1)
      try {
        await withTimeout(bot.pathfinder.goto(goal), opts.timeoutMs ?? 45000, 'moveTo timeout')
      } finally {
        bot.pathfinder.setGoal(null)
      }
      return { position: vec(bot.entity.position), via: 'mineflayer-pathfinder' }
    })
  }

  look(yaw: number, pitch: number) {
    return this.result('look', async () => {
      const bot = this.require()
      await bot.look(yaw, pitch, true)
      return { yaw: round(yaw), pitch: round(pitch) }
    })
  }

  lookAt(target: V3) {
    return this.result('lookAt', async () => {
      const bot = this.require()
      await bot.lookAt(toVec3(target), true)
      return { yaw: round(bot.entity.yaw), pitch: round(bot.entity.pitch) }
    })
  }

  jump() {
    return this.result('jump', async () => {
      const bot = this.require()
      bot.setControlState('jump', true)
      await sleep(100)
      bot.setControlState('jump', false)
      return { jumped: true, position: vec(bot.entity.position) }
    })
  }

  sneak(on: boolean) {
    return this.result('sneak', async () => {
      this.require().setControlState('sneak', on)
      return { sneak: on }
    })
  }

  dig(position: BlockPos) {
    return this.result('dig', async () => {
      const bot = this.require()
      const pos = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
      const block = bot.blockAt(pos)
      if (!block) throw new Error(`no block at ${JSON.stringify(pos)} (chunk not loaded?)`)
      if (block.name === 'air' || block.name === 'cave_air') throw new Error('block is air')
      // Auto-equip fastest matching tool for 100x-speed mining
      const bestTool = (bot.pathfinder as any)?.bestHarvestTool?.(block)
      if (bestTool) {
        try {
          await bot.equip(bestTool, 'hand')
        } catch {}
      }
      await withTimeout(bot.dig(block, true), 25000, 'dig timeout')
      return { block: block.name, position: { x: pos.x, y: pos.y, z: pos.z }, verified: true }
    })
  }

  place(blockName: string, position: BlockPos, face?: V3) {
    return this.result('place', async () => {
      const bot = this.require()
      const short = blockName.replace(/^minecraft:/, '')
      const item = bot.inventory.items().find((i) => i.name === short || i.name === blockName)
      if (!item) throw new Error(`not carrying ${short}`)
      await bot.equip(item, 'hand')
      const target = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
      const offsets = face
        ? [toVec3(face).scaled(-1)]
        : [
            new Vec3(0, -1, 0),
            new Vec3(0, 1, 0),
            new Vec3(1, 0, 0),
            new Vec3(-1, 0, 0),
            new Vec3(0, 0, 1),
            new Vec3(0, 0, -1),
          ]
      for (const off of offsets) {
        const ref = bot.blockAt(target.plus(off))
        if (!ref || ref.name === 'air' || ref.name === 'cave_air') continue
        try {
          await bot.placeBlock(ref, off.scaled(-1))
          return { block: short, position: { x: target.x, y: target.y, z: target.z }, verified: true }
        } catch {
          // try next face
        }
      }
      throw new Error('no solid reference block adjacent to target')
    })
  }

  use(hand: 'main' | 'off' = 'main') {
    return this.result('use', async () => {
      const bot = this.require()
      bot.activateItem(hand === 'off')
      await sleep(50)
      bot.deactivateItem()
      return { hand }
    })
  }

  useOn(position: BlockPos, face: V3 = { x: 0, y: 1, z: 0 }) {
    return this.result('useOn', async () => {
      const bot = this.require()
      const block = bot.blockAt(toVec3(position))
      if (!block) throw new Error('block not loaded')
      await bot.activateBlock(block, toVec3(face))
      return { block: block.name, position }
    })
  }

  openContainer(position: BlockPos) {
    return this.result('openContainer', async () => {
      const bot = this.require()
      const block = bot.blockAt(toVec3(position))
      if (!block) throw new Error('container block not loaded')
      const win = await withTimeout(bot.openContainer(block), 5000, 'openContainer timeout')
      this.activeWindow = win
      const state: ContainerState = {
        windowId: win.id,
        type: String(win.type ?? block.name),
        position,
        slots: win.containerItems().map(invSlot),
      }
      return state
    })
  }

  closeContainer() {
    return this.result('closeContainer', async () => {
      const bot = this.require()
      if (this.activeWindow) {
        bot.closeWindow(this.activeWindow)
        this.activeWindow = null
      }
      return { closed: true }
    })
  }

  containerTransfer(opts: { position: BlockPos; direction: 'deposit' | 'withdraw'; item: string; count?: number }) {
    return this.result('containerTransfer', async () => {
      const bot = this.require()
      const block = bot.blockAt(toVec3(opts.position))
      if (!block) throw new Error('container block not loaded')
      const win: any = await withTimeout(bot.openContainer(block), 5000, 'openContainer timeout')
      const short = opts.item.replace(/^minecraft:/, '')
      let moved = 0
      try {
        if (opts.direction === 'deposit') {
          const item = bot.inventory.items().find((i) => i.name === short || i.name.includes(short))
          if (!item) throw new Error(`item ${short} not in inventory`)
          const amount = Math.min(opts.count ?? item.count, item.count)
          await win.deposit(item.type, null, amount)
          moved = amount
        } else {
          const item = win.containerItems().find((i: any) => i.name === short || i.name.includes(short))
          if (!item) throw new Error(`item ${short} not in container`)
          const amount = Math.min(opts.count ?? item.count, item.count)
          await win.withdraw(item.type, null, amount)
          moved = amount
        }
      } finally {
        win.close()
      }
      return { direction: opts.direction, item: short, count: moved, position: opts.position }
    })
  }

  attack(entityId: string | number) {
    return this.result('attack', async () => {
      const bot = this.require()
      const entity =
        bot.entities[entityId as number] ?? Object.values(bot.entities).find((e) => String(e.id) === String(entityId))
      if (!entity) throw new Error(`entity ${entityId} not found`)
      await bot.lookAt(entity.position.offset(0, (entity.height ?? 1.2) * 0.7, 0), true)
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          bot.off('entityHurt', hurt)
        }
        const hurt = (e: typeof entity) => {
          if (e.id === entity.id) {
            cleanup()
            resolve()
          }
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error('target damage not confirmed'))
        }, 1500)
        bot.on('entityHurt', hurt)
        bot.attack(entity)
      })
      return { entity: entity.name ?? entityId, distance: round(entity.position.distanceTo(bot.entity.position)) }
    })
  }

  equip(itemName: string, destination: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet' = 'hand') {
    return this.result('equip', async () => {
      const bot = this.require()
      const short = itemName.replace(/^minecraft:/, '')
      const item = bot.inventory.items().find((i) => i.name === short || i.name.includes(short))
      if (!item) throw new Error(`${short} not in inventory`)
      const dest = destination === 'offhand' ? 'off-hand' : destination
      await bot.equip(item, dest as any)
      return { item: item.name, destination }
    })
  }

  drop(itemName: string, count = 1) {
    return this.result('drop', async () => {
      const bot = this.require()
      const short = itemName.replace(/^minecraft:/, '')
      const item = bot.inventory.items().find((i) => i.name === short || i.name.includes(short))
      if (!item) throw new Error(`${short} not in inventory`)
      const amount = Math.min(count, item.count)
      await bot.toss(item.type, null, amount)
      return { item: item.name, count: amount }
    })
  }

  craft(itemName: string, count = 1) {
    return this.result('craft', async () => {
      const bot = this.require()
      const mcData = (await import('minecraft-data')).default
      const data = mcData(bot.version)
      const short = itemName.replace(/^minecraft:/, '')
      const item = data.itemsByName[short]
      if (!item) throw new Error(`unknown item ${short}`)
      const table = bot.findBlock({ matching: data.blocksByName.crafting_table.id, maxDistance: 5 })
      // Try 2x2 first if no table needed, else use table
      let recipes = bot.recipesFor(item.id, null, 1, null)
      let usedTable: any = null
      if (!recipes.length && table) {
        recipes = bot.recipesFor(item.id, null, 1, table)
        usedTable = table
      }
      if (!recipes.length) throw new Error(`no recipe for ${short}${table ? '' : ' (no crafting table nearby)'}`)
      const perCraft = recipes[0]!.result?.count ?? 1
      const crafts = Math.max(1, Math.ceil(count / perCraft))
      const initial = bot.inventory.count(item.id, null)
      await bot.craft(recipes[0]!, crafts, usedTable)
      await inventoryChange(bot, () => bot.inventory.count(item.id, null) >= initial + perCraft * crafts)
      return { item: item.name, count: crafts * perCraft, usedTable: Boolean(usedTable) }
    })
  }

  smelt(position: BlockPos, input: string, fuel: string, count: number) {
    return this.result('smelt', async () => {
      const bot = this.require()
      const block = bot.blockAt(toVec3(position))
      const item = bot.inventory.items().find((i) => i.name === input && i.count >= count)
      const burn = bot.inventory.items().find((i) => i.name === fuel)
      if (!block || !item || !burn) throw new Error('missing furnace, input or fuel')
      const furnace = await bot.openFurnace(block)
      try {
        if (furnace.inputItem() || furnace.outputItem()) throw new Error('furnace occupied')
        await furnace.putFuel(burn.type, null, Math.ceil(count / 8))
        await furnace.putInput(item.type, null, count)
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer)
            furnace.off('update', check)
          }
          const check = () => {
            if ((furnace.outputItem()?.count ?? 0) >= count) {
              cleanup()
              resolve()
            }
          }
          const timer = setTimeout(
            () => {
              cleanup()
              reject(new Error('smelt timeout'))
            },
            count * 12000 + 5000,
          )
          furnace.on('update', check)
          check()
        })
        const output = await furnace.takeOutput()
        return { item: output.name, count: output.count }
      } finally {
        await furnace.close()
      }
    })
  }

  eat(foodName?: string) {
    return this.result('eat', async () => {
      const bot = this.require()
      const items = bot.inventory.items()
      let food = foodName
        ? items.find((i) => i.name === foodName.replace(/^minecraft:/, '') || i.name.includes(foodName))
        : undefined
      if (!food) {
        for (const preferred of FOOD_ORDER) {
          food = items.find((i) => i.name === preferred)
          if (food) break
        }
      }
      if (!food) {
        food = items.find(
          (i: any) =>
            i.foodPoints || /cooked|bread|apple|carrot|potato|beef|pork|chicken|mutton|salmon|cod/.test(i.name),
        )
      }
      if (!food) throw new Error('no food in inventory')
      await bot.equip(food, 'hand')
      const initial = bot.inventory.count(food.type, null)
      await bot.consume()
      await inventoryChange(bot, () => bot.inventory.count(food.type, null) < initial)
      return { item: food.name, food: bot.food }
    })
  }

  sleep(position?: BlockPos) {
    return this.result('sleep', async () => {
      const bot = this.require()
      const bed = position
        ? bot.blockAt(toVec3(position))
        : bot.findBlock({ matching: (b) => b.name.includes('bed'), maxDistance: 8 })
      if (!bed) throw new Error('no bed nearby')
      await bot.sleep(bed)
      return { bed: bed.name }
    })
  }

  respawn() {
    return this.result('respawn', async () => {
      const bot = this.require()
      const done = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('respawn not confirmed')), 5000)
        bot.once('spawn', () => {
          clearTimeout(t)
          resolve()
        })
      })
      bot.respawn()
      await done
      return { respawned: true, position: vec(bot.entity.position) }
    })
  }

  chat(message: string) {
    if (message.trimStart().startsWith('/'))
      return Promise.resolve({ ok: false, action: 'chat', edition: this.edition, error: 'Use plain chat text' })
    return this.result('chat', async () => {
      this.require().chat(message)
      return { message }
    })
  }

  async scan(radius: number, filter?: string[]): Promise<NearbyBlock[]> {
    const bot = this.require()
    const origin = bot.entity.position
    const normFilter = filter?.map((f) => f.replace(/^minecraft:/, ''))
    const matches = (name: string) => !normFilter?.length || normFilter.some((f) => name === f || name.includes(f))
    const found: NearbyBlock[] = []
    const r = Math.min(Math.max(1, Math.floor(radius)), 32)
    for (let x = -r; x <= r; x++) {
      for (let y = -r; y <= r; y++) {
        for (let z = -r; z <= r; z++) {
          if (x * x + y * y + z * z > r * r) continue
          const p = origin.offset(x, y, z)
          const block = bot.blockAt(p)
          if (!block || block.name === 'air' || block.name === 'cave_air') continue
          if (!matches(block.name)) continue
          found.push({
            position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
            name: block.name,
            distance: round(origin.distanceTo(p)),
            hardness: typeof block.hardness === 'number' ? block.hardness : undefined,
          })
        }
      }
    }
    return found.sort((a, b) => a.distance - b.distance).slice(0, 200)
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const obs = await this.observe()
    return renderVoxelScreenshot(this.voxelWorld, obs, opts)
  }

  onChat(fn: (m: { username: string; message: string }) => void) {
    this.events.on('chat', fn)
  }
}

function vec(v: { x: number; y: number; z: number }): V3 {
  return { x: round(v.x), y: round(v.y), z: round(v.z) }
}
function round(n: number): number {
  return Math.round(n * 100) / 100
}
function invSlot(item: any): InventorySlot {
  return {
    slot: item.slot,
    name: item.name,
    displayName: item.displayName,
    count: item.count,
    itemId: item.type,
    durability: item.durabilityUsed,
    maxDurability: item.maxDurability,
    nbt: item.nbt ?? undefined,
  }
}
async function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  let t: NodeJS.Timeout
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(msg)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(t!)
  }
}

function inventoryChange(bot: Bot, ready: () => boolean): Promise<void> {
  if (ready()) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      bot.inventory.off('updateSlot', check)
    }
    const check = () => {
      if (ready()) {
        cleanup()
        resolve()
      }
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('inventory change not confirmed'))
    }, 3000)
    bot.inventory.on('updateSlot', check)
  })
}

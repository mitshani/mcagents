import { EventEmitter } from 'node:events'
import bedrock from 'bedrock-protocol'
import { getBedrockRegistry, type BedrockBlockRegistry } from '../bedrock/block-registry.js'
import { BedrockWorld } from '../bedrock/world.js'
import { BEDROCK_EYE_HEIGHT, BedrockPhysics, type PhysicsControl } from '../bedrock/physics.js'
import { findBedrockPath } from '../bedrock/pathfinder.js'
import { BedrockInventory, EMPTY_BEDROCK_ITEM, ISR_LEGACY_TYPE, type RawBedrockItem } from '../bedrock/inventory.js'
import { renderVoxelScreenshot } from '../render/screenshot.js'
import type {
  ActionResult,
  BlockPos,
  ConnectOptions,
  ContainerState,
  Edition,
  MoveOptions,
  NearbyBlock,
  Observation,
  PlayerDriver,
  ScreenshotOptions,
  ScreenshotResult,
  Vec3,
  VoxelWorld,
} from '../core/types.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const r2 = (n: number) => Math.round(n * 100) / 100
const dist3 = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)

const HOSTILE_MOBS =
  /zombie|skeleton|creeper|spider|enderman|witch|pillager|vindicator|evoker|ravager|blaze|ghast|hoglin|piglin_brute|wither|warden|phantom|drowned|husk|stray|slime|magma_cube|silverfish|shulker|guardian/i
const FOOD_ITEMS =
  /enchanted_golden_apple|golden_carrot|cooked_beef|steak|cooked_porkchop|golden_apple|cooked_mutton|cooked_salmon|baked_potato|bread|cooked_chicken|cooked_rabbit|cooked_cod|carrot|apple|melon_slice|sweet_berries|beetroot|cookie|pumpkin_pie|mushroom_stew|rabbit_stew|dried_kelp|beef|porkchop|chicken|mutton/i

const FACE_NORMALS: Array<{ face: number; vec: Vec3; click: Vec3 }> = [
  { face: 1, vec: { x: 0, y: 1, z: 0 }, click: { x: 0.5, y: 1.0, z: 0.5 } },
  { face: 0, vec: { x: 0, y: -1, z: 0 }, click: { x: 0.5, y: 0.0, z: 0.5 } },
  { face: 2, vec: { x: 0, y: 0, z: -1 }, click: { x: 0.5, y: 0.5, z: 0.0 } },
  { face: 3, vec: { x: 0, y: 0, z: 1 }, click: { x: 0.5, y: 0.5, z: 1.0 } },
  { face: 4, vec: { x: -1, y: 0, z: 0 }, click: { x: 0.0, y: 0.5, z: 0.5 } },
  { face: 5, vec: { x: 1, y: 0, z: 0 }, click: { x: 1.0, y: 0.5, z: 0.5 } },
]

function faceNumberFromNormal(face?: Vec3): { face: number; click: Vec3 } {
  if (!face) return { face: 1, click: { x: 0.5, y: 1.0, z: 0.5 } }
  if (face.y > 0) return { face: 1, click: { x: 0.5, y: 1.0, z: 0.5 } }
  if (face.y < 0) return { face: 0, click: { x: 0.5, y: 0.0, z: 0.5 } }
  if (face.z < 0) return { face: 2, click: { x: 0.5, y: 0.5, z: 0.0 } }
  if (face.z > 0) return { face: 3, click: { x: 0.5, y: 0.5, z: 1.0 } }
  if (face.x < 0) return { face: 4, click: { x: 0.0, y: 0.5, z: 0.5 } }
  return { face: 5, click: { x: 1.0, y: 0.5, z: 0.5 } }
}

/** Sequential action queue so concurrent MCP / mc_code calls never race packets. */
class ActionQueue {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn)
    this.tail = next.catch(() => undefined)
    return next
  }
}

/**
 * 100% Client-Side Bedrock Edition PlayerDriver.
 *
 * Zero RCON, zero BDS console FIFO, zero server cheats or plugins.
 * Features:
 * - Clean spawn handshake (`respawn` state=1 + `set_local_player_as_initialized` + `serverbound_loading_screen`)
 * - Full `level_chunk` + `subchunk` v8/v9 binary decoding + FNV-1a 32-bit block state hashes + `update_block` deltas
 * - Real 20 Hz `PlayerAuthInput` survival physics with AABB collision & server reconciliation
 * - 3D A* pathfinding over decoded chunks (walk, sprint, jump, swim, dig, pillar)
 * - Confirmed survival digging via `PlayerAuthInput.block_action` + `transaction(break_block)`
 * - Real block placement, container open, bed sleep, combat & eating via `InventoryTransaction`
 * - Real inventory management, dropping, chest transfers & 2x2 / 3x3 crafting via `ItemStackRequest`
 * - Client-side headless voxel screenshots (`mc_screenshot`)
 */
export class BedrockPlayer implements PlayerDriver {
  readonly edition: Edition
  username = 'Agent'

  protected client: any = null
  protected events = new EventEmitter()
  private queue = new ActionQueue()
  private tick = 0n
  private tickTimer: NodeJS.Timeout | null = null
  private closed = false

  protected registry: BedrockBlockRegistry
  world: BedrockWorld
  physics: BedrockPhysics
  readonly inventory = new BedrockInventory()

  protected gamemode = 'survival'
  protected dimension = 'overworld'
  protected health = 20
  protected food = 20
  protected saturation = 5
  protected xpLevel = 0
  protected xpPoints = 0
  protected timeOfDay = 0
  protected weather: 'clear' | 'rain' | 'thunder' = 'clear'
  protected effects = new Map<number, { name: string; amplifier: number; duration: number }>()
  protected entities = new Map<
    string,
    { name: string; type: string; position: Vec3; velocity?: Vec3; hostile: boolean }
  >()
  protected players = new Map<string, { username: string; uuid?: string; position: Vec3; gamemode?: string }>()
  protected eduFeaturesEnabled = false
  protected worldBuilder = false
  protected activeNpcDialogue: { npcName: string; dialogue: string; screenName: string } | null = null
  protected agentPosition: Vec3 | null = null

  /** Active movement controls sampled at 20 Hz by the physics ticker */
  private control: PhysicsControl = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
  private pendingBlockActions: Array<{ action: string; position: BlockPos; face: number }> = []
  private pendingTransaction: any = null
  private lastChunkRequestAt = 0
  private lastChunkCenter = { cx: Number.NaN, cz: Number.NaN }
  private openContainerPos: BlockPos | null = null

  constructor(
    protected readonly log: (msg: string) => void = () => {},
    edition: Edition = 'bedrock',
    defaultVersion = '1.26.60',
  ) {
    this.edition = edition
    this.registry = getBedrockRegistry(defaultVersion)
    this.world = new BedrockWorld(this.registry)
    this.physics = new BedrockPhysics(this.world)
    this.events.setMaxListeners(50)
  }

  isConnected(): boolean {
    return Boolean(this.client && !this.closed)
  }

  getWorld(): VoxelWorld {
    return this.world
  }

  async connect(opts: ConnectOptions): Promise<void> {
    const version = opts.version ?? process.env.MC_BEDROCK_VERSION ?? this.registry.version
    if (version !== this.registry.version) {
      this.registry = getBedrockRegistry(version)
      this.world = new BedrockWorld(this.registry)
      this.physics = new BedrockPhysics(this.world)
    }

    this.username = opts.username
    this.closed = false
    this.world.clear()
    this.entities.clear()
    this.players.clear()
    this.inventory.slots.clear()
    this.inventory.armor.clear()
    this.inventory.offhand = null

    const transport = opts.transport ?? 'nethernet'
    const clientOptions: Record<string, unknown> = {
      host: opts.host,
      port: opts.port,
      username: opts.username,
      offline: opts.offline !== false,
      version,
      transport,
      connectTimeout: opts.timeoutMs ?? 25000,
      conLog: (m: string) => this.log(`[${this.edition}] ${m}`),
    }
    if (transport === 'nethernet') {
      clientOptions.nethernet = {
        signalling: opts.signalling ?? 'lan',
        ...(opts.networkId ? { networkId: BigInt(opts.networkId) } : {}),
      }
    }

    const client = bedrock.createClient(clientOptions as any)
    this.client = client
    this.bindPacketHandlers(client)

    await new Promise<void>((resolve, reject) => {
      const timeoutMs = opts.timeoutMs ?? 30000
      const timer = setTimeout(() => reject(new Error(`${this.edition} spawn timeout after ${timeoutMs}ms`)), timeoutMs)

      let gotRealSpawnPos = false
      const onRespawn = (p: any) => {
        if (p.state === 1 && p.position && p.position.y < 400) {
          this.physics.setFromEyePosition(p.position, { x: 0, y: 0, z: 0 }, true)
          gotRealSpawnPos = true
        }
      }
      client.on('respawn', onRespawn)

      client.once('spawn', async () => {
        try {
          client.queue('request_chunk_radius', { chunk_radius: 6, max_radius: 8 })
          client.queue('set_local_player_as_initialized', { runtime_entity_id: client.entityId })
          // Critical for BDS 1.21.30–1.26+: clear the serverbound loading screen gate
          // so the server immediately begins accepting PlayerAuthInput packets.
          client.queue('serverbound_loading_screen', { type: 1 })
          client.queue('serverbound_loading_screen', { type: 2 })

          // Wait briefly if respawn(state=1) hasn't arrived yet
          if (!gotRealSpawnPos && this.physics.state.eye.y > 400)
            await this.waitForEvent('respawn_ready', () => true, 3000)

          // Stream nearby subchunks around our real spawn position
          this.requestSurroundingSubchunks(3)
          this.startTicking()

          // Wait briefly until the spawn chunk's subchunks are decoded (event-driven)
          if (this.world.getLoadedSubchunkCount() < 4) {
            await this.waitForEvent('subchunk', () => this.world.getLoadedSubchunkCount() >= 4, 2500)
          }
          if (this.physics.state.eye.y > 400 || !this.world.getLoadedSubchunkCount())
            throw new Error('spawn terrain unavailable')

          clearTimeout(timer)
          resolve()
        } catch (err) {
          clearTimeout(timer)
          reject(err)
        }
      })

      client.once('close', () => {
        this.closed = true
        this.stopTicking()
        clearTimeout(timer)
        reject(new Error('connection closed before spawn'))
      })
    })
  }

  protected bindPacketHandlers(client: any): void {
    client.on('start_game', (p: any) => {
      if (p.player_position && p.player_position.y < 400) {
        this.physics.setFromEyePosition(p.player_position, { x: 0, y: 0, z: 0 }, true)
      }
      this.gamemode = String(p.player_gamemode === 'fallback' ? p.world_gamemode : p.player_gamemode)
      this.dimension = String(p.dimension ?? 'overworld')
      this.world.dimension = this.dimension === 'nether' ? 1 : this.dimension === 'end' ? 2 : 0
      this.world.useHashes = p.block_network_ids_are_hashes !== false
      this.physics.state.yaw = p.rotation?.y ?? 0
      this.physics.state.pitch = p.rotation?.x ?? 0
      this.tick = BigInt(p.current_tick ?? 0)
      this.eduFeaturesEnabled = Boolean(p.edu_features_enabled)
    })

    client.on('item_registry', (p: any) => {
      this.inventory.loadItemRegistry(p.itemstates ?? [])
    })

    client.on('crafting_data', (p: any) => {
      this.inventory.loadCraftingData(p)
    })

    client.on('respawn', (p: any) => {
      if (p.state === 1 && p.position && p.position.y < 400) {
        this.physics.setFromEyePosition(p.position, { x: 0, y: 0, z: 0 }, true)
        this.events.emit('respawn_ready', p.position)
      }
    })

    client.on('move_player', (p: any) => {
      if (BigInt(p.runtime_id) === BigInt(client.entityId ?? -1)) {
        this.physics.setFromEyePosition(p.position, undefined, p.on_ground)
        this.physics.state.yaw = p.yaw ?? this.physics.state.yaw
        this.physics.state.pitch = p.pitch ?? this.physics.state.pitch
        this.events.emit('self_move', this.physics.state.feet)
        return
      }
      const key = String(p.runtime_id)
      const pl = this.players.get(key)
      if (pl) pl.position = { x: p.position.x, y: p.position.y - BEDROCK_EYE_HEIGHT, z: p.position.z }
      const ent = this.entities.get(key)
      if (ent) ent.position = { x: p.position.x, y: p.position.y, z: p.position.z }
    })

    client.on('correct_player_move_prediction', (p: any) => {
      if (p.position) {
        this.physics.setFromEyePosition(p.position, p.delta, p.on_ground)
      }
    })

    client.on('set_entity_motion', (p: any) => {
      if (BigInt(p.runtime_entity_id) === BigInt(client.entityId ?? -1) && p.velocity) {
        this.physics.state.velocity = { x: p.velocity.x, y: p.velocity.y, z: p.velocity.z }
      }
    })

    client.on('level_chunk', (p: any) => {
      const missingYs = this.world.handleLevelChunk(p)
      if (missingYs.length > 0 && this.client) {
        const feet = this.physics.state.feet
        const cx = Math.floor(feet.x / 16)
        const cz = Math.floor(feet.z / 16)
        // Prioritize subchunk requests near the player so local terrain decodes instantly
        if (Math.abs(p.x - cx) <= 4 && Math.abs(p.z - cz) <= 4) {
          this.sendSubchunkRequest(p.x, p.z, missingYs)
        }
      }
    })

    client.on('subchunk', (p: any) => {
      const count = this.world.handleSubchunk(p)
      if (count > 0) this.events.emit('subchunk', count)
    })

    client.on('update_block', (p: any) => {
      const block = this.world.setBlockRuntimeId(
        p.position.x,
        p.position.y,
        p.position.z,
        p.block_runtime_id,
        p.layer ?? 0,
      )
      this.events.emit('block_update', { position: p.position, block })
    })

    client.on('update_subchunk_blocks', (p: any) => {
      this.world.handleUpdateSubchunkBlocks(p)
      for (const b of p.blocks ?? []) {
        const block = this.registry.resolve(b.runtime_id, this.world.useHashes)
        this.events.emit('block_update', { position: b.position, block })
      }
    })

    client.on('inventory_content', (p: any) => {
      this.inventory.handleInventoryContent(p)
      this.events.emit('inventory_update', p.window_id)
    })

    client.on('inventory_slot', (p: any) => {
      this.inventory.handleInventorySlot(p)
      this.events.emit('inventory_update', p.window_id)
    })

    client.on('item_stack_response', (p: any) => {
      this.inventory.handleItemStackResponse(p)
    })

    client.on('player_hotbar', (p: any) => {
      if (typeof p.selected_slot === 'number') this.inventory.selectedHotbarSlot = p.selected_slot
    })

    client.on('container_open', (p: any) => {
      this.inventory.openWindowId = typeof p.window_id === 'number' ? p.window_id : Number(p.window_id) || 2
      this.inventory.openWindowType = String(p.window_type ?? 'container')
      this.openContainerPos = p.coordinates ? { x: p.coordinates.x, y: p.coordinates.y, z: p.coordinates.z } : null
      this.events.emit('container_open', p)
    })

    client.on('container_close', (p: any) => {
      this.inventory.openWindowId = null
      this.inventory.openWindowType = null
      this.inventory.containerSlots.clear()
      this.openContainerPos = null
      this.events.emit('container_close', p)
    })

    client.on('update_attributes', (p: any) => {
      if (BigInt(p.runtime_entity_id ?? client.entityId) !== BigInt(client.entityId ?? -1)) return
      for (const attr of p.attributes ?? []) {
        if (attr.name === 'minecraft:health') this.health = attr.current
        else if (attr.name === 'minecraft:player.hunger') this.food = attr.current
        else if (attr.name === 'minecraft:player.saturation') this.saturation = attr.current
        else if (attr.name === 'minecraft:player.level') this.xpLevel = Math.floor(attr.current)
        else if (attr.name === 'minecraft:player.experience') this.xpPoints = attr.current
      }
    })

    client.on('set_health', (p: any) => {
      this.health = p.health
    })

    client.on('set_time', (p: any) => {
      this.timeOfDay = (((p.time ?? 0) % 24000) + 24000) % 24000
    })

    client.on('level_event', (p: any) => {
      if (p.event === 'start_rain') this.weather = 'rain'
      else if (p.event === 'start_thunderstorm') this.weather = 'thunder'
      else if (p.event === 'stop_rain' || p.event === 'stop_thunderstorm') this.weather = 'clear'
    })

    client.on('mob_effect', (p: any) => {
      if (BigInt(p.runtime_entity_id) !== BigInt(client.entityId ?? -1)) return
      if (p.event_id === 'remove') this.effects.delete(p.effect_id)
      else
        this.effects.set(p.effect_id, { name: `effect_${p.effect_id}`, amplifier: p.amplifier, duration: p.duration })
    })

    client.on('add_player', (p: any) => {
      this.players.set(String(p.runtime_id), {
        username: p.username,
        uuid: p.uuid,
        position: { x: p.position.x, y: p.position.y - BEDROCK_EYE_HEIGHT, z: p.position.z },
        gamemode: String(p.gamemode ?? ''),
      })
    })

    client.on('entity_event', (p: { event_id: string; runtime_entity_id: bigint }) => {
      if (['hurt_animation', 'death_animation'].includes(p.event_id))
        this.events.emit('hurt', String(p.runtime_entity_id))
    })
    client.on('add_entity', (p: any) => {
      const name = String(p.entity_type ?? p.identifier ?? 'entity').replace(/^minecraft:/, '')
      this.entities.set(String(p.runtime_id), {
        name,
        type: name,
        position: { x: p.position.x, y: p.position.y, z: p.position.z },
        velocity: p.velocity,
        hostile: HOSTILE_MOBS.test(name),
      })
      if (name === 'agent') {
        this.agentPosition = { x: p.position.x, y: p.position.y, z: p.position.z }
      }
    })

    const drops = new Map<string, RawBedrockItem>()
    client.on('take_item_entity', (p: { runtime_entity_id: bigint; target: number }) => {
      const id = String(p.runtime_entity_id)
      const item = drops.get(id)
      drops.delete(id)
      this.entities.delete(id)
      if (!item || String(p.target) !== String(client.entityId)) return
      // BDS sends TakeItemActor without a slot packet for merged stacks.
      // Subsequent InventoryContent and ItemStackResponse always supersede this prediction.
      const slot = this.inventory.findStackableOrEmptySlot(item.network_id)
      if (slot >= 0) {
        const old = this.inventory.slots.get(slot)
        this.inventory.slots.set(slot, old ? { ...old, count: Math.min(64, old.count + item.count) } : { ...item })
        this.events.emit('inventory_update', 'inventory')
      }
    })
    client.on('add_item_entity', (p: any) => {
      if (p.item?.network_id) drops.set(String(p.runtime_entity_id), p.item)
      const itemName = p.item?.network_id ? this.inventory.getItemName(p.item) : 'item'
      this.entities.set(String(p.runtime_entity_id), {
        name: `item:${itemName}`,
        type: 'item',
        position: { x: p.position.x, y: p.position.y, z: p.position.z },
        hostile: false,
      })
    })

    client.on('move_entity_delta', (p: any) => {
      const ent = this.entities.get(String(p.runtime_entity_id))
      if (ent) {
        if (p.x !== undefined) ent.position.x = p.x
        if (p.y !== undefined) ent.position.y = p.y
        if (p.z !== undefined) ent.position.z = p.z
        if (ent.name === 'agent') this.agentPosition = { ...ent.position }
      }
    })

    client.on('remove_entity', (p: any) => {
      const id = String(p.entity_id_self ?? p.entity_id)
      drops.delete(id)
      this.entities.delete(id)
      this.players.delete(id)
    })

    client.on('text', (p: any) => {
      if (p.type === 'chat' || p.type === 'whisper' || p.type === 'raw' || p.type === 'system') {
        this.events.emit('chat', { username: p.source_name ?? 'server', message: p.message })
      }
    })

    // Education-compatible packet listeners (harmless on standard BDS, active on Edu servers)
    client.on('set_entity_data', (p: any) => {
      if (String(p.runtime_entity_id) !== String(client.entityId)) return
      for (const m of p.metadata ?? []) if (m.key === 'player_bed_position' && m.value) this.events.emit('bed', m.value)
    })
    client.on('npc_dialogue', (p: any) => {
      if (p.action_type === 'open') {
        this.activeNpcDialogue = {
          npcName: String(p.npc_name ?? 'NPC'),
          dialogue: String(p.dialogue ?? ''),
          screenName: String(p.screen_name ?? ''),
        }
      } else {
        this.activeNpcDialogue = null
      }
    })

    client.on('update_abilities', (p: any) => {
      if (p.abilities?.some?.((a: any) => a.ability === 'world_builder' && a.value)) {
        this.worldBuilder = true
      }
    })

    client.on('kick', (p: any) => {
      this.closed = true
      this.stopTicking()
      this.log(`kicked: ${JSON.stringify(p)}`)
    })
    client.on('disconnect', (p: any) => {
      this.closed = true
      this.stopTicking()
      this.log(`disconnected: ${JSON.stringify(p)}`)
    })
    client.on('close', () => {
      this.closed = true
      this.stopTicking()
    })
    client.on('error', (err: Error) => this.log(`error: ${err.message}`))
  }

  private sendSubchunkRequest(cx: number, cz: number, ys: number[]): void {
    if (!this.client || ys.length === 0) return
    try {
      this.client.queue('subchunk_request', {
        dimension: this.world.dimension,
        origin: { x: cx, y: 0, z: cz },
        requests: ys.map((y) => ({ x: 0, y, z: 0 })),
      })
    } catch {
      // Ignore transient queue error during disconnect
    }
  }

  private requestSurroundingSubchunks(radius = 3): void {
    if (!this.client) return
    const now = Date.now()
    const feet = this.physics.state.feet
    const cx = Math.floor(feet.x / 16)
    const cz = Math.floor(feet.z / 16)
    if (cx === this.lastChunkCenter.cx && cz === this.lastChunkCenter.cz && now - this.lastChunkRequestAt < 1500) {
      return
    }
    this.lastChunkCenter = { cx, cz }
    this.lastChunkRequestAt = now

    const missing = this.world.getMissingSubchunksAround(feet.x, feet.z, radius)
    if (missing.length === 0) return
    // Batch up to 64 subchunk offsets per packet relative to player chunk origin
    for (let i = 0; i < missing.length; i += 64) {
      const slice = missing.slice(i, i + 64)
      try {
        this.client.queue('subchunk_request', {
          dimension: this.world.dimension,
          origin: { x: cx, y: 0, z: cz },
          requests: slice.map((m) => ({ x: m.cx - cx, y: m.sy, z: m.cz - cz })),
        })
      } catch {
        break
      }
    }
  }

  private startTicking(): void {
    if (this.tickTimer) return
    this.tickTimer = setInterval(() => {
      if (!this.client || this.closed) return
      try {
        this.sendPhysicsTick()
      } catch {
        // connection closed; disconnect() clears timer
      }
    }, 50)
  }

  private stopTicking(): void {
    if (this.tickTimer) clearInterval(this.tickTimer)
    this.tickTimer = null
  }

  private sendPhysicsTick(): void {
    const client = this.client
    if (!client) return

    const { delta, flags, moveVector } = this.physics.step(this.control)
    const blockActions = this.pendingBlockActions.length > 0 ? this.pendingBlockActions.splice(0) : undefined
    const tx = this.pendingTransaction
    this.pendingTransaction = null

    if (blockActions) flags.push('block_action')
    if (tx) flags.push('item_interact')

    const yaw = this.physics.state.yaw
    const pitch = this.physics.state.pitch
    const yawRad = (yaw * Math.PI) / 180
    const pitchRad = (pitch * Math.PI) / 180
    const camOrient = {
      x: -Math.sin(yawRad) * Math.cos(pitchRad),
      y: -Math.sin(pitchRad),
      z: Math.cos(yawRad) * Math.cos(pitchRad),
    }

    client.queue('player_auth_input', {
      pitch,
      yaw,
      position: this.physics.state.eye,
      move_vector: moveVector,
      head_yaw: yaw,
      input_data: flags,
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: pitch, z: yaw },
      tick: this.tick++,
      delta,
      transaction: tx ?? undefined,
      item_stack_request: undefined,
      block_action: blockActions,
      analogue_move_vector: moveVector,
      camera_orientation: camOrient,
      raw_move_vector: moveVector,
    })

    this.events.emit('tick')
    // Stream missing subchunks smoothly as the player crosses chunk boundaries
    const feet = this.physics.state.feet
    if (Math.floor(feet.x / 16) !== this.lastChunkCenter.cx || Math.floor(feet.z / 16) !== this.lastChunkCenter.cz) {
      this.requestSurroundingSubchunks(3)
    }
  }

  async disconnect(): Promise<void> {
    this.stopTicking()
    this.closed = true
    try {
      this.client?.disconnect?.()
    } catch {}
    this.client = null
    await sleep(60)
  }

  protected requireClient(): any {
    if (!this.client || this.closed) throw new Error(`${this.edition} player is not connected`)
    return this.client
  }

  protected result<T>(action: string, fn: () => Promise<T>): Promise<ActionResult<T>> {
    return this.queue.run(async () => {
      const started = Date.now()
      try {
        const detail = await fn()
        return { ok: true, action, edition: this.edition, detail, ms: Date.now() - started }
      } catch (err) {
        return {
          ok: false,
          action,
          edition: this.edition,
          error: err instanceof Error ? err.message : String(err),
          ms: Date.now() - started,
        }
      }
    })
  }

  private waitForEvent<T = any>(
    event: string,
    predicate: (payload: T) => boolean,
    timeoutMs: number,
  ): Promise<T | null> {
    return new Promise((resolve) => {
      const onEvent = (payload: T) => {
        if (!predicate(payload)) return
        clearTimeout(timer)
        this.events.off(event, onEvent)
        resolve(payload)
      }
      const timer = setTimeout(() => {
        this.events.off(event, onEvent)
        resolve(null)
      }, timeoutMs)
      this.events.on(event, onEvent)
    })
  }

  private aimAtPoint(target: Vec3): { yaw: number; pitch: number } {
    const eye = this.physics.state.eye
    const dx = target.x - eye.x
    const dy = target.y - eye.y
    const dz = target.z - eye.z
    const yaw = (Math.atan2(-dx, dz) * 180) / Math.PI
    const pitch = (-Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI
    this.physics.state.yaw = yaw
    this.physics.state.pitch = pitch
    return { yaw: r2(yaw), pitch: r2(pitch) }
  }

  async observe(): Promise<Observation> {
    this.requireClient()
    const pos = this.physics.state.feet
    const players = [...this.players.entries()].map(([id, p]) => ({
      username: p.username,
      uuid: p.uuid,
      entityId: id,
      position: { x: r2(p.position.x), y: r2(p.position.y), z: r2(p.position.z) },
      distance: r2(dist3(pos, p.position)),
      gamemode: p.gamemode,
    }))
    const entities = [...this.entities.entries()]
      .map(([id, e]) => ({
        id,
        name: e.name,
        type: e.type,
        position: { x: r2(e.position.x), y: r2(e.position.y), z: r2(e.position.z) },
        distance: r2(dist3(pos, e.position)),
        hostile: e.hostile,
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 40)

    const inventory = this.inventory.toInventorySlots()
    const held = this.inventory.getHeldItem()

    return {
      edition: this.edition,
      username: this.username,
      connected: true,
      dimension: this.dimension,
      gamemode: this.gamemode,
      position: { x: r2(pos.x), y: r2(pos.y), z: r2(pos.z) },
      yaw: r2(this.physics.state.yaw),
      pitch: r2(this.physics.state.pitch),
      velocity: {
        x: r2(this.physics.state.velocity.x),
        y: r2(this.physics.state.velocity.y),
        z: r2(this.physics.state.velocity.z),
      },
      onGround: this.physics.state.onGround,
      health: r2(this.health),
      food: r2(this.food),
      saturation: r2(this.saturation),
      experience: { level: this.xpLevel, points: r2(this.xpPoints) },
      time: { timeOfDay: this.timeOfDay, day: 0 },
      weather: this.weather,
      loadedChunks: this.world.getLoadedChunkCount(),
      inventory,
      heldItem: held
        ? {
            slot: this.inventory.selectedHotbarSlot,
            name: this.inventory.getItemName(held),
            count: held.count,
            itemId: held.network_id,
            stackId: held.stack_id,
          }
        : null,
      armor: this.inventory.toArmorSlots(),
      offhand: this.inventory.offhand
        ? {
            slot: -1,
            name: this.inventory.getItemName(this.inventory.offhand),
            count: this.inventory.offhand.count,
            itemId: this.inventory.offhand.network_id,
            stackId: this.inventory.offhand.stack_id,
          }
        : null,
      players,
      entities,
      effects: [...this.effects.values()],
      ...(this.eduFeaturesEnabled || this.edition === 'education'
        ? {
            eduFeatures: {
              enabled: this.eduFeaturesEnabled,
              worldBuilder: this.worldBuilder,
              activeNpcDialogue: this.activeNpcDialogue,
              agentPosition: this.agentPosition,
            },
          }
        : {}),
    }
  }

  look(yaw: number, pitch: number): Promise<ActionResult> {
    return this.result('look', async () => {
      this.requireClient()
      this.physics.state.yaw = yaw
      this.physics.state.pitch = pitch
      await this.waitForEvent('tick', () => true, 250)
      return { yaw: r2(yaw), pitch: r2(pitch) }
    })
  }

  lookAt(target: Vec3): Promise<ActionResult> {
    return this.result('lookAt', async () => {
      this.requireClient()
      const aimed = this.aimAtPoint(target)
      await this.waitForEvent('tick', () => true, 250)
      return aimed
    })
  }

  jump(): Promise<ActionResult> {
    return this.result('jump', async () => {
      this.requireClient()
      this.control.jump = true
      await sleep(110)
      this.control.jump = false
      return {
        jumped: true,
        position: {
          x: r2(this.physics.state.feet.x),
          y: r2(this.physics.state.feet.y),
          z: r2(this.physics.state.feet.z),
        },
      }
    })
  }

  sneak(on: boolean): Promise<ActionResult> {
    return this.result('sneak', async () => {
      this.requireClient()
      this.control.sneak = on
      await this.waitForEvent('tick', () => true, 250)
      return { sneak: on }
    })
  }

  /**
   * Real client-side A* pathfinding + 20 Hz physics navigation over decoded Bedrock chunks.
   * Zero teleport cheats - walks, sprints, jumps, swims, and optionally digs/pillars.
   */
  moveTo(target: Vec3, opts: MoveOptions = {}): Promise<ActionResult> {
    return this.result('moveTo', async () => {
      this.requireClient()
      const timeoutMs = opts.timeoutMs ?? 30000
      const range = opts.range ?? 1.0
      const sprint = opts.sprint ?? true
      const deadline = Date.now() + timeoutMs

      this.requestSurroundingSubchunks(3)

      let stepsCompleted = 0
      while (Date.now() < deadline) {
        const feet = this.physics.state.feet
        const curDist = dist3(feet, target)
        if (curDist <= range) {
          this.control = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
          return {
            position: { x: r2(feet.x), y: r2(feet.y), z: r2(feet.z) },
            distance: r2(curDist),
            steps: stepsCompleted,
            via: 'astar+physics',
          }
        }

        const scaffoldSlot = this.findScaffoldBlock()
        const path = findBedrockPath(this.world, feet, target, {
          ...opts,
          range,
          hasScaffoldBlocks: Boolean(scaffoldSlot),
        })

        if (!path || path.length === 0) {
          // Direct local steer fallback if within 2 blocks or chunks still streaming
          const dx = target.x - feet.x
          const dz = target.z - feet.z
          const horiz = Math.hypot(dx, dz)
          if (horiz <= range) break
          this.physics.state.yaw = (Math.atan2(-dx, dz) * 180) / Math.PI
          this.control = {
            forward: 1,
            strafe: 0,
            jump: this.physics.state.horizontalCollision || target.y > feet.y + 0.5 || this.physics.state.inWater,
            sprint: sprint && horiz > 2.5,
            sneak: false,
          }
          await sleep(100)
          continue
        }

        // Follow planned A* waypoints, replanning if blocked or drifted
        for (const node of path) {
          if (Date.now() >= deadline) break

          if (node.breakBlocks?.length) {
            this.control = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
            for (const bpos of node.breakBlocks) {
              await this.digBlockInternal(bpos)
            }
          }

          if (node.placeBlock && scaffoldSlot) {
            this.control = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
            const blockName = this.inventory.getItemName(scaffoldSlot.item)
            if (node.action === 'pillar' && node.y > Math.floor(this.physics.state.feet.y)) {
              this.control.jump = true
              await sleep(180)
              await this.placeBlockInternal(blockName, node.placeBlock)
              this.control.jump = false
            } else {
              await this.placeBlockInternal(blockName, node.placeBlock)
            }
          }

          const wx = node.x + 0.5
          const wy = node.y
          const wz = node.z + 0.5
          const nodeDeadline = Math.min(deadline, Date.now() + 2600)

          while (Date.now() < nodeDeadline) {
            const cur = this.physics.state.feet
            const dx = wx - cur.x
            const dz = wz - cur.z
            const horiz = Math.hypot(dx, dz)
            const dy = wy - cur.y
            if (horiz < 0.35 && Math.abs(dy) < 0.65) {
              stepsCompleted++
              break
            }

            this.physics.state.yaw = (Math.atan2(-dx, dz) * 180) / Math.PI
            const needJump =
              node.action === 'jump' ||
              node.action === 'swim' ||
              dy > 0.45 ||
              this.physics.state.horizontalCollision ||
              this.physics.state.inWater

            this.control = {
              forward: 1,
              strafe: 0,
              jump: needJump,
              sprint: sprint && node.action === 'walk' && horiz > 0.7 && !this.physics.state.inWater,
              sneak: false,
            }
            await sleep(50)
          }

          // Re-check goal arrival early
          if (dist3(this.physics.state.feet, target) <= range) break
        }
      }

      this.control = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
      const finalPos = this.physics.state.feet
      const finalDist = dist3(finalPos, target)
      if (finalDist > range) {
        throw new Error(
          `moveTo timed out at (${r2(finalPos.x)}, ${r2(finalPos.y)}, ${r2(finalPos.z)}), distance=${r2(finalDist)}`,
        )
      }
      return {
        position: { x: r2(finalPos.x), y: r2(finalPos.y), z: r2(finalPos.z) },
        distance: r2(finalDist),
        steps: stepsCompleted,
        via: 'astar+physics',
      }
    })
  }

  private findScaffoldBlock(): { slot: number; item: RawBedrockItem } | null {
    for (const name of [
      'dirt',
      'cobblestone',
      'netherrack',
      'stone',
      'sand',
      'red_sand',
      'oak_planks',
      'spruce_planks',
    ]) {
      const hit = this.inventory.findSlotByName(name)
      if (hit) return hit
    }
    return null
  }

  /**
   * 100% Client-Side Survival Digging via `PlayerAuthInput.block_action` + `transaction(break_block)`.
   * Computes accurate break ticks from block hardness + held tool, aims at the visible face,
   * and confirms destruction via server `update_block` -> `air`.
   */
  dig(position: BlockPos): Promise<ActionResult> {
    return this.result('dig', async () => this.digBlockInternal(position))
  }

  private async digBlockInternal(position: BlockPos): Promise<{
    block: string
    position: BlockPos
    ticks: number
    verified: boolean
  }> {
    this.requireClient()
    const pos = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
    const block = this.world.getBlock(pos.x, pos.y, pos.z)
    if (!block) throw new Error(`block at (${pos.x},${pos.y},${pos.z}) is in an unloaded chunk`)
    if (block.name === 'air' || block.name === 'cave_air') throw new Error('block is already air')
    if (!block.diggable || block.hardness < 0) throw new Error(`block ${block.name} is not diggable`)

    const eye = this.physics.state.eye
    const center = { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 }
    const d = dist3(eye, center)
    if (d > 6.5) throw new Error(`block at (${pos.x},${pos.y},${pos.z}) is out of reach (${r2(d)} blocks)`)

    // Choose visible face closest to eye
    let face = 1
    let click = { x: 0.5, y: 1.0, z: 0.5 }
    let bestFaceDist = Infinity
    for (const f of FACE_NORMALS) {
      const fp = { x: pos.x + f.click.x, y: pos.y + f.click.y, z: pos.z + f.click.z }
      const fd = dist3(eye, fp)
      if (fd < bestFaceDist) {
        bestFaceDist = fd
        face = f.face
        click = f.click
      }
    }

    // Aim precisely at clicked face
    this.aimAtPoint({ x: pos.x + click.x, y: pos.y + click.y, z: pos.z + click.z })

    const held = this.inventory.getHeldItem()
    const heldName = held ? this.inventory.getItemName(held) : null
    const breakTicks =
      this.gamemode === 'creative'
        ? 1
        : Math.min(
            400,
            this.registry.estimateBreakTicks(block, heldName, this.physics.state.onGround, this.physics.state.inWater),
          )

    // Start listening for server confirmation BEFORE sending stop/predict_break
    let broken = false
    const onUpdate = (ev: { position: BlockPos; block: { name: string } }) => {
      if (
        ev.position.x === pos.x &&
        ev.position.y === pos.y &&
        ev.position.z === pos.z &&
        (ev.block.name === 'air' || ev.block.name === 'cave_air')
      ) {
        broken = true
      }
    }
    this.events.on('block_update', onUpdate)

    try {
      this.pendingBlockActions.push({ action: 'start_break', position: pos, face })
      for (let t = 0; t < breakTicks && !broken; t++) {
        await this.waitForEvent('tick', () => true, 250)
        if (!broken) this.pendingBlockActions.push({ action: 'crack_break', position: pos, face })
      }

      this.pendingBlockActions.push(
        { action: 'predict_break', position: pos, face },
        { action: 'stop_break', position: { x: 0, y: 0, z: 0 }, face: 0 },
      )
      this.pendingTransaction = {
        legacy: { legacy_request_id: 0 },
        actions: [],
        data: {
          action_type: 'break_block',
          trigger_type: 'player_input',
          block_position: pos,
          face,
          hotbar_slot: this.inventory.selectedHotbarSlot,
          hand: 'main_hand',
          held_item: held ?? EMPTY_BEDROCK_ITEM,
          player_pos: { ...this.physics.state.eye },
          click_pos: click,
          block_runtime_id: 0,
          client_prediction: 'success',
          client_cooldown_state: 'off',
        },
      }

      // Event-driven confirmation wait (max 800ms)
      if (!broken) await this.waitForEvent('block_update', () => broken, 1500)
    } finally {
      this.events.off('block_update', onUpdate)
    }

    if (!broken) {
      throw new Error(`dig of ${block.name} at (${pos.x},${pos.y},${pos.z}) was not confirmed by server`)
    }
    return { block: block.name, position: pos, ticks: breakTicks, verified: true }
  }

  /**
   * 100% Client-Side Survival Block Placement via `MobEquipment` + `InventoryTransaction(item_use, click_block)`.
   * Confirmed by server `update_block` packet.
   */
  place(blockName: string, position: BlockPos, face?: Vec3): Promise<ActionResult> {
    return this.result('place', async () => this.placeBlockInternal(blockName, position, face))
  }

  private async placeBlockInternal(
    blockName: string,
    position: BlockPos,
    face?: Vec3,
  ): Promise<{
    block: string
    position: BlockPos
    verified: boolean
  }> {
    const client = this.requireClient()
    const target = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
    const shortName = blockName.replace(/^minecraft:/, '')

    // Equip the block into an active hotbar slot
    const { slot: hotbarSlot, item: heldItem } = await this.equipToHotbarInternal(shortName)

    // Find a solid adjacent reference block to click against
    const candidates = face
      ? [{ face: faceNumberFromNormal(face).face, vec: face, click: faceNumberFromNormal(face).click }]
      : FACE_NORMALS

    let supportPos: BlockPos | null = null
    let clickFace = 1
    let clickOffset = { x: 0.5, y: 1.0, z: 0.5 }
    let supportRid = 0

    for (const c of candidates) {
      const sx = target.x - c.vec.x
      const sy = target.y - c.vec.y
      const sz = target.z - c.vec.z
      const blk = this.world.getBlock(sx, sy, sz)
      if (blk && blk.solid) {
        supportPos = { x: sx, y: sy, z: sz }
        clickFace = c.face
        clickOffset = c.click
        supportRid = (this.world.getBlockRuntimeId(sx, sy, sz) ?? 0) >>> 0
        break
      }
    }
    if (!supportPos) {
      throw new Error(`no solid adjacent block around (${target.x},${target.y},${target.z}) to place against`)
    }

    this.aimAtPoint({
      x: supportPos.x + clickOffset.x,
      y: supportPos.y + clickOffset.y,
      z: supportPos.z + clickOffset.z,
    })
    await this.waitForEvent('tick', () => true, 250)

    const waitConfirm = this.waitForEvent<{ position: BlockPos; block: { name: string } }>(
      'block_update',
      (ev) =>
        ev.position.x === target.x &&
        ev.position.y === target.y &&
        ev.position.z === target.z &&
        (ev.block.name === shortName || (shortName === 'bed' && ev.block.name.endsWith('_bed'))),
      1000,
    )

    this.pendingTransaction = {
      legacy: { legacy_request_id: 0 },
      actions: [],
      data: {
        action_type: 'click_block',
        trigger_type: 'player_input',
        block_position: supportPos,
        face: clickFace,
        hotbar_slot: hotbarSlot,
        hand: 'main_hand',
        held_item: heldItem,
        player_pos: { ...this.physics.state.eye },
        click_pos: clickOffset,
        block_runtime_id: supportRid,
        client_prediction: 'success',
        client_cooldown_state: 'off',
      },
    }

    const confirmed = await waitConfirm
    if (!confirmed) {
      throw new Error(
        `block placement of ${shortName} at (${target.x},${target.y},${target.z}) was rejected or not confirmed`,
      )
    }
    return { block: confirmed.block.name, position: target, verified: true }
  }

  private async equipToHotbarInternal(itemName: string): Promise<{ slot: number; item: RawBedrockItem }> {
    const client = this.requireClient()
    const found = this.inventory.findSlotByName(itemName)
    if (!found) throw new Error(`item "${itemName}" not found in inventory`)

    let hotbarSlot = found.slot
    let item = found.item

    // If item is in main inventory (slots 9..35), move/swap it into hotbar via ItemStackRequest
    if (found.slot >= 9) {
      const targetSlot = this.inventory.findEmptySlot(true)
      const destSlot = targetSlot >= 0 && targetSlot < 9 ? targetSlot : this.inventory.selectedHotbarSlot
      const destExisting = this.inventory.slots.get(destSlot)

      await this.withPlayerInventoryOpen(async () => {
        if (destExisting) {
          const resp = await this.inventory.sendRequest(client, [
            {
              type_id: 'swap',
              legacy_type_id: ISR_LEGACY_TYPE.swap,
              source: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: found.slot,
                stack_id: item.stack_id ?? 0,
              },
              destination: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: destSlot,
                stack_id: destExisting.stack_id ?? 0,
              },
            },
          ])
          if (resp.status !== 'ok') throw new Error(`swap to hotbar failed (status=${resp.status})`)
          const tpls = new Map<string, Partial<RawBedrockItem>>([
            [`inv:${destSlot}`, item],
            [`inv:${found.slot}`, destExisting],
          ])
          this.inventory.slots.delete(destSlot)
          this.inventory.slots.delete(found.slot)
          this.inventory.applyResponseContainers(resp, tpls)
        } else {
          const resp = await this.inventory.sendRequest(client, [
            {
              type_id: 'place',
              legacy_type_id: ISR_LEGACY_TYPE.place,
              count: item.count,
              source: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: found.slot,
                stack_id: item.stack_id ?? 0,
              },
              destination: { slot_type: { container_id: 'hotbar_and_inventory' }, slot: destSlot, stack_id: 0 },
            },
          ])
          if (resp.status !== 'ok') throw new Error(`move to hotbar failed (status=${resp.status})`)
          this.inventory.applyResponseContainers(resp, new Map([[`inv:${destSlot}`, item]]))
        }
      })

      hotbarSlot = destSlot
      item = this.inventory.slots.get(hotbarSlot) ?? item
    }

    this.inventory.selectedHotbarSlot = hotbarSlot
    client.queue('mob_equipment', {
      runtime_entity_id: client.entityId,
      item,
      slot: hotbarSlot,
      selected_slot: hotbarSlot,
      window_id: 'inventory',
    })
    return { slot: hotbarSlot, item }
  }

  private async withPlayerInventoryOpen<T>(fn: () => Promise<T>): Promise<T> {
    const client = this.requireClient()
    const alreadyOpen = this.inventory.openWindowId !== null
    if (!alreadyOpen) {
      const waitOpen = this.waitForEvent('container_open', () => true, 1200)
      client.queue('interact', { action_id: 'open_inventory', target_entity_id: client.entityId })
      await waitOpen
    }
    try {
      return await fn()
    } finally {
      if (!alreadyOpen && this.inventory.openWindowId !== null) {
        const wid = this.inventory.openWindowId
        client.queue('container_close', { window_id: wid, window_type: 'inventory', server: false })
        this.inventory.openWindowId = null
        this.inventory.openWindowType = null
      }
    }
  }

  equip(
    itemName: string,
    destination: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet' = 'hand',
  ): Promise<ActionResult> {
    return this.result('equip', async () => {
      const client = this.requireClient()
      if (destination === 'hand') {
        const { slot, item } = await this.equipToHotbarInternal(itemName)
        return { item: this.inventory.getItemName(item), slot, destination }
      }

      const found = this.inventory.findSlotByName(itemName)
      if (!found) throw new Error(`item "${itemName}" not in inventory`)
      const armorSlotMap: Record<string, { containerId: string; slot: number }> = {
        offhand: { containerId: 'offhand', slot: 1 },
        head: { containerId: 'armor', slot: 0 },
        torso: { containerId: 'armor', slot: 1 },
        legs: { containerId: 'armor', slot: 2 },
        feet: { containerId: 'armor', slot: 3 },
      }
      const target = armorSlotMap[destination]!
      await this.withPlayerInventoryOpen(async () => {
        const resp = await this.inventory.sendRequest(client, [
          {
            type_id: 'place',
            legacy_type_id: ISR_LEGACY_TYPE.place,
            count: 1,
            source: {
              slot_type: { container_id: 'hotbar_and_inventory' },
              slot: found.slot,
              stack_id: found.item.stack_id ?? 0,
            },
            destination: { slot_type: { container_id: target.containerId }, slot: target.slot, stack_id: 0 },
          },
        ])
        if (resp.status !== 'ok') throw new Error(`equip to ${destination} failed (status=${resp.status})`)
        this.inventory.applyResponseContainers(resp)
      })
      return { item: this.inventory.getItemName(found.item), destination }
    })
  }

  drop(itemName: string, count = 1): Promise<ActionResult> {
    return this.result('drop', async () => {
      const client = this.requireClient()
      const found = this.inventory.findSlotByName(itemName)
      if (!found) throw new Error(`item "${itemName}" not in inventory`)
      const dropCount = Math.max(1, Math.min(count, found.item.count))

      await this.withPlayerInventoryOpen(async () => {
        const resp = await this.inventory.sendRequest(client, [
          {
            type_id: 'drop',
            legacy_type_id: ISR_LEGACY_TYPE.drop,
            count: dropCount,
            source: {
              slot_type: { container_id: 'hotbar_and_inventory' },
              slot: found.slot,
              stack_id: found.item.stack_id ?? 0,
            },
            randomly: false,
          },
        ])
        if (resp.status !== 'ok') throw new Error(`drop failed (status=${resp.status})`)
        this.inventory.applyResponseContainers(resp)
      })

      return { item: this.inventory.getItemName(found.item), count: dropCount, via: 'item_stack_request' }
    })
  }

  /**
   * 100% Client-Side Survival Crafting via `ItemStackRequest` (`craft_recipe` + `consume` + `place`).
   * Automatically uses 2x2 inventory grid (`slots 28..31`) or opens a nearby `crafting_table`
   * for 3x3 recipes (`slots 32..40`).
   */
  craft(itemName: string, count = 1): Promise<ActionResult> {
    return this.result('craft', async () => {
      const client = this.requireClient()
      const shortName = itemName.replace(/^minecraft:/, '').toLowerCase()

      // Try 2x2 inventory craft first; if recipe requires 3x3, open a nearby crafting_table
      let plan = this.inventory.findCraftableRecipe(shortName, 2)
      let gridBaseSlot = 28
      let openedTable = false

      if (!plan) {
        const plan3 = this.inventory.findCraftableRecipe(shortName, 3)
        if (!plan3) {
          throw new Error(`no craftable recipe for "${shortName}" with current inventory`)
        }
        const tables = this.world.scan(this.physics.state.feet, 5, ['crafting_table'], 5)
        if (tables.length === 0) {
          throw new Error(`"${shortName}" requires a 3x3 crafting_table within 5 blocks`)
        }
        const tablePos = tables[0]!.position
        await this.openContainerInternal(tablePos)
        openedTable = true
        plan = plan3
        gridBaseSlot = 32
      }

      const outputPerCraft = Math.max(1, plan.recipe.output[0]?.count ?? 1)
      const craftsNeeded = Math.max(1, Math.ceil(count / outputPerCraft))
      let totalCrafted = 0

      const executeCrafts = async () => {
        for (let iter = 0; iter < craftsNeeded; iter++) {
          const curPlan = this.inventory.findCraftableRecipe(shortName, openedTable ? 3 : 2)
          if (!curPlan) break

          const placedGridSlots: Array<{ gridSlot: number; stackId: number; count: number }> = []

          // 1. Place each required ingredient into the crafting_input grid
          for (const step of curPlan.assignments) {
            const curItem = this.inventory.slots.get(step.invSlot)
            if (!curItem || curItem.count < step.count) {
              throw new Error(`ran out of ingredients mid-craft for ${shortName}`)
            }
            const gridSlot = gridBaseSlot + step.gridIndex
            const placeResp = await this.inventory.sendRequest(client, [
              {
                type_id: 'place',
                legacy_type_id: ISR_LEGACY_TYPE.place,
                count: step.count,
                source: {
                  slot_type: { container_id: 'hotbar_and_inventory' },
                  slot: step.invSlot,
                  stack_id: curItem.stack_id ?? 0,
                },
                destination: {
                  slot_type: { container_id: 'crafting_input' },
                  slot: gridSlot,
                  stack_id: 0,
                },
              },
            ])
            if (placeResp.status !== 'ok') {
              throw new Error(
                `placing ingredient in crafting grid slot ${gridSlot} failed (status=${placeResp.status})`,
              )
            }
            this.inventory.applyResponseContainers(placeResp)
            const gridSlotResp = placeResp.containers
              ?.find((c: any) => c.slot_type?.container_id === 'crafting_input')
              ?.slots?.find((s: any) => s.slot === gridSlot)
            placedGridSlots.push({
              gridSlot,
              stackId: Number(gridSlotResp?.item_stack_id ?? 0),
              count: step.count,
            })
          }

          // 2. Execute craft_recipe + consume(crafting_input) + place(creative_output:50 -> inventory)
          const outMeta = curPlan.recipe.output[0]!
          const destSlot = this.inventory.findStackableOrEmptySlot(outMeta.network_id)
          if (destSlot < 0) throw new Error('inventory full; cannot receive crafted item')
          const destExisting = this.inventory.slots.get(destSlot)
          const reqId = this.inventory.nextRequestId()

          const craftActions: any[] = [
            {
              type_id: 'craft_recipe',
              legacy_type_id: ISR_LEGACY_TYPE.craft_recipe,
              recipe_network_id: curPlan.recipe.networkId,
              times_crafted: 1,
            },
            ...placedGridSlots.map((g) => ({
              type_id: 'consume',
              legacy_type_id: ISR_LEGACY_TYPE.consume,
              count: g.count,
              source: {
                slot_type: { container_id: 'crafting_input' },
                slot: g.gridSlot,
                stack_id: g.stackId,
              },
            })),
            {
              type_id: 'place',
              legacy_type_id: ISR_LEGACY_TYPE.place,
              count: outMeta.count,
              source: {
                slot_type: { container_id: 'creative_output' },
                slot: 50,
                stack_id: reqId,
              },
              destination: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: destSlot,
                stack_id: destExisting?.stack_id ?? 0,
              },
            },
          ]

          const craftResp = await new Promise<{ status: string | number; containers?: any[] }>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('craft ItemStackRequest timeout')), 3000)
            const onResp = (p: any) => {
              const hit = (p.responses ?? []).find((r: any) => Number(r.request_id) === reqId)
              if (!hit) return
              clearTimeout(timer)
              client.off('item_stack_response', onResp)
              resolve(hit)
            }
            client.on('item_stack_response', onResp)
            client.queue('item_stack_request', {
              requests: [{ request_id: reqId, actions: craftActions, custom_names: [], cause: 'chat_public' }],
            })
          })

          if (craftResp.status !== 'ok') {
            throw new Error(`craft_recipe for ${shortName} failed (status=${craftResp.status})`)
          }

          this.inventory.applyResponseContainers(
            craftResp,
            new Map([
              [
                `inv:${destSlot}`,
                {
                  network_id: outMeta.network_id,
                  metadata: outMeta.metadata ?? 0,
                  block_runtime_id: outMeta.block_runtime_id ?? 0,
                },
              ],
            ]),
          )
          totalCrafted += outMeta.count
        }
      }

      try {
        if (openedTable) await executeCrafts()
        else await this.withPlayerInventoryOpen(executeCrafts)
      } finally {
        if (openedTable) await this.closeContainerInternal()
      }

      return {
        item: shortName,
        count: totalCrafted,
        via: openedTable ? 'item_stack_request:3x3' : 'item_stack_request:2x2',
      }
    })
  }

  use(hand: 'main' | 'off' = 'main'): Promise<ActionResult> {
    return this.result('use', async () => {
      const client = this.requireClient()
      const held = hand === 'off' ? this.inventory.offhand : this.inventory.getHeldItem()
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_air',
            trigger_type: 'player_input',
            block_position: { x: 0, y: 0, z: 0 },
            face: 255,
            hotbar_slot: this.inventory.selectedHotbarSlot,
            hand: hand === 'off' ? 'off_hand' : 'main_hand',
            held_item: held ?? EMPTY_BEDROCK_ITEM,
            player_pos: { ...this.physics.state.eye },
            click_pos: { x: 0, y: 0, z: 0 },
            block_runtime_id: 0,
            client_prediction: 'success',
            client_cooldown_state: 'off',
          },
        },
      })
      return { hand, item: held ? this.inventory.getItemName(held) : 'empty' }
    })
  }

  useOn(position: BlockPos, face?: Vec3): Promise<ActionResult> {
    return this.result('useOn', async () => {
      const client = this.requireClient()
      const pos = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
      const { face: faceNum, click } = faceNumberFromNormal(face)
      const rid = (this.world.getBlockRuntimeId(pos.x, pos.y, pos.z) ?? 0) >>> 0
      const held = this.inventory.getHeldItem()

      this.aimAtPoint({ x: pos.x + click.x, y: pos.y + click.y, z: pos.z + click.z })
      await this.waitForEvent('tick', () => true, 250)

      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_block',
            trigger_type: 'player_input',
            block_position: pos,
            face: faceNum,
            hotbar_slot: this.inventory.selectedHotbarSlot,
            hand: 'main_hand',
            held_item: held ?? EMPTY_BEDROCK_ITEM,
            player_pos: { ...this.physics.state.eye },
            click_pos: click,
            block_runtime_id: rid,
            client_prediction: 'success',
            client_cooldown_state: 'off',
          },
        },
      })
      return { position: pos, block: this.world.getBlock(pos.x, pos.y, pos.z)?.name ?? 'unknown' }
    })
  }

  openContainer(position: BlockPos) {
    return this.result('openContainer', async () => this.openContainerInternal(position))
  }

  private async openContainerInternal(position: BlockPos): Promise<ContainerState> {
    const client = this.requireClient()
    const pos = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) }
    const rid = (this.world.getBlockRuntimeId(pos.x, pos.y, pos.z) ?? 0) >>> 0
    this.aimAtPoint({ x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 })
    await this.waitForEvent('tick', () => true, 250)

    const waitOpen = this.waitForEvent('container_open', () => true, 2000)
    const content = this.waitForEvent('inventory_update', (id) => Number(id) === this.inventory.openWindowId, 2000)
    const held = this.inventory.getHeldItem()
    client.queue('inventory_transaction', {
      transaction: {
        legacy: { legacy_request_id: 0 },
        transaction_type: 'item_use',
        actions: [],
        transaction_data: {
          action_type: 'click_block',
          trigger_type: 'player_input',
          block_position: pos,
          face: 1,
          hotbar_slot: this.inventory.selectedHotbarSlot,
          hand: 'main_hand',
          held_item: held ?? EMPTY_BEDROCK_ITEM,
          player_pos: { ...this.physics.state.eye },
          click_pos: { x: 0.5, y: 1.0, z: 0.5 },
          block_runtime_id: rid,
          client_prediction: 'success',
          client_cooldown_state: 'off',
        },
      },
    })

    const opened = await waitOpen
    if (!opened) throw new Error(`container at (${pos.x},${pos.y},${pos.z}) did not open`)
    if (this.world.getBlock(pos.x, pos.y, pos.z)?.name !== 'crafting_table' && (await content) === null) {
      await this.closeContainerInternal()
      throw new Error('container contents not received')
    }
    return {
      windowId: this.inventory.openWindowId ?? 2,
      type: this.inventory.openWindowType ?? 'container',
      position: pos,
      slots: this.inventory.toContainerSlots(),
    }
  }

  closeContainer() {
    return this.result('closeContainer', async () => {
      await this.closeContainerInternal()
      return { closed: true }
    })
  }

  private async closeContainerInternal(): Promise<void> {
    if (!this.client || this.inventory.openWindowId === null) return
    const wid = this.inventory.openWindowId
    const wtype = this.inventory.openWindowType ?? 'container'
    this.client.queue('container_close', { window_id: wid, window_type: wtype, server: false })
    this.inventory.openWindowId = null
    this.inventory.openWindowType = null
    this.inventory.containerSlots.clear()
    await sleep(60)
  }

  containerTransfer(opts: { position: BlockPos; direction: 'deposit' | 'withdraw'; item: string; count?: number }) {
    return this.result('containerTransfer', async () => {
      const client = this.requireClient()
      const state = await this.openContainerInternal(opts.position)
      const containerId = state.type === 'barrel' ? 'barrel' : 'container'
      const targetName = opts.item.replace(/^minecraft:/, '').toLowerCase()
      const wanted = opts.count ?? 64
      let moved = 0

      try {
        if (opts.direction === 'deposit') {
          const src = this.inventory.findSlotByName(targetName)
          if (!src) throw new Error(`item "${opts.item}" not in player inventory`)
          let destSlot = -1
          for (let s = 0; s < 27; s++) {
            const cur = this.inventory.containerSlots.get(s)
            if (!cur || (cur.network_id === src.item.network_id && cur.count < 64)) {
              destSlot = s
              break
            }
          }
          if (destSlot < 0) throw new Error('container is full')
          const amount = Math.min(wanted, src.item.count)
          const destExisting = this.inventory.containerSlots.get(destSlot)
          const resp = await this.inventory.sendRequest(client, [
            {
              type_id: 'place',
              legacy_type_id: ISR_LEGACY_TYPE.place,
              count: amount,
              source: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: src.slot,
                stack_id: src.item.stack_id ?? 0,
              },
              destination: {
                slot_type: { container_id: containerId },
                slot: destSlot,
                stack_id: destExisting?.stack_id ?? 0,
              },
            },
          ])
          if (resp.status !== 'ok') throw new Error(`deposit failed (status=${resp.status})`)
          this.inventory.applyResponseContainers(resp, new Map([[`container:${destSlot}`, src.item]]))
          moved = amount
        } else {
          let srcSlot = -1
          let srcItem: RawBedrockItem | null = null
          for (const [s, it] of this.inventory.containerSlots) {
            if (this.inventory.getItemName(it).toLowerCase().includes(targetName)) {
              srcSlot = s
              srcItem = it
              break
            }
          }
          if (srcSlot < 0 || !srcItem) throw new Error(`item "${opts.item}" not found in container`)
          const destSlot = this.inventory.findStackableOrEmptySlot(srcItem.network_id)
          if (destSlot < 0) throw new Error('player inventory is full')
          const amount = Math.min(wanted, srcItem.count)
          const destExisting = this.inventory.slots.get(destSlot)
          const resp = await this.inventory.sendRequest(client, [
            {
              type_id: 'place',
              legacy_type_id: ISR_LEGACY_TYPE.place,
              count: amount,
              source: { slot_type: { container_id: containerId }, slot: srcSlot, stack_id: srcItem.stack_id ?? 0 },
              destination: {
                slot_type: { container_id: 'hotbar_and_inventory' },
                slot: destSlot,
                stack_id: destExisting?.stack_id ?? 0,
              },
            },
          ])
          if (resp.status !== 'ok') throw new Error(`withdraw failed (status=${resp.status})`)
          this.inventory.applyResponseContainers(resp, new Map([[`inv:${destSlot}`, srcItem]]))
          moved = amount
        }
      } finally {
        await this.closeContainerInternal()
      }

      return { direction: opts.direction, item: opts.item, count: moved, position: opts.position }
    })
  }

  smelt(position: BlockPos, input: string, fuel: string, count: number) {
    return this.result('smelt', async () => {
      const client = this.requireClient()
      if (!Number.isInteger(count) || count < 1 || count > 64 || !['coal', 'charcoal'].includes(fuel))
        throw new Error('expected 1..64 items and coal or charcoal')
      const state = await this.openContainerInternal(position)
      try {
        if (state.type !== 'furnace' || state.slots.length) throw new Error('expected empty furnace')
        const slot = (container_id: string, slot: number, stack_id = 0) => ({
          slot_type: { container_id },
          slot,
          stack_id,
        })
        for (const [name, amount, index, cid] of [
          [fuel, Math.ceil(count / 8), 1, 'furnace_fuel'],
          [input, count, 0, 'furnace_ingredient'],
        ] as const) {
          const src = this.inventory.findSlotByName(name)
          if (!src || src.item.count < amount) throw new Error('missing ' + name)
          const ack = await this.inventory.sendRequest(client, [
            {
              type_id: 'place',
              legacy_type_id: ISR_LEGACY_TYPE.place,
              count: amount,
              source: slot('hotbar_and_inventory', src.slot, src.item.stack_id),
              destination: slot(cid, index),
            },
          ])
          if (ack.status !== 'ok') throw new Error(cid + ' rejected: ' + ack.status)
          this.inventory.applyResponseContainers(ack, new Map([['container:' + index, src.item]]))
        }
        const ready = () => (this.inventory.containerSlots.get(2)?.count ?? 0) >= count
        if (!ready()) await this.waitForEvent('inventory_update', ready, count * 12000 + 5000)
        const output = this.inventory.containerSlots.get(2)
        if (!output || !ready()) throw new Error('smelt timeout')
        const dest = this.inventory.findEmptySlot()
        if (dest < 0) throw new Error('no space for output')
        const ack = await this.inventory.sendRequest(client, [
          {
            type_id: 'take',
            legacy_type_id: ISR_LEGACY_TYPE.take,
            count,
            source: slot('furnace_output', 2, output.stack_id),
            destination: slot('hotbar_and_inventory', dest),
          },
        ])
        if (ack.status !== 'ok') throw new Error('output rejected: ' + ack.status)
        this.inventory.applyResponseContainers(ack, new Map([['inv:' + dest, output]]))
        return { item: this.inventory.getItemName(output), count }
      } finally {
        await this.closeContainerInternal()
      }
    })
  }

  attack(entityId: string | number): Promise<ActionResult> {
    return this.result('attack', async () => {
      const client = this.requireClient()
      const key = String(entityId)
      const ent = this.entities.get(key) ?? this.players.get(key)
      if (!ent) throw new Error(`entity ${entityId} not found`)
      const d = dist3(this.physics.state.feet, ent.position)
      if (d > 6.0) throw new Error(`entity ${entityId} is out of melee reach (${r2(d)} blocks)`)

      this.aimAtPoint({ x: ent.position.x, y: ent.position.y + 0.9, z: ent.position.z })
      await sleep(50)

      const held = this.inventory.getHeldItem()
      const hit = this.waitForEvent('hurt', (id) => id === key, 1500)
      client.queue('animate', {
        action_id: 'swing_arm',
        runtime_entity_id: client.entityId,
        data: 0,
        has_swing_source: false,
        hand: 'main_hand',
      })
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use_on_entity',
          actions: [],
          transaction_data: {
            entity_runtime_id: BigInt(entityId),
            action_type: 'attack',
            hotbar_slot: this.inventory.selectedHotbarSlot,
            hand: 'main_hand',
            held_item: held ?? EMPTY_BEDROCK_ITEM,
            player_pos: { ...this.physics.state.eye },
            click_pos: { x: 0, y: 0.9, z: 0 },
          },
        },
      })
      if (!(await hit)) throw new Error('target damage not confirmed')
      return { entityId, target: 'name' in ent ? ent.name : ent.username, distance: r2(d), via: 'item_use_on_entity' }
    })
  }

  /** 100% Client-Side Eating via `InventoryTransaction(item_use, click_air)` + `entity_event(eating_item)` + `item_release(consume)`. */
  eat(foodName?: string): Promise<ActionResult> {
    return this.result('eat', async () => {
      const client = this.requireClient()
      let found: { slot: number; item: RawBedrockItem } | null = null
      if (foodName) {
        found = this.inventory.findSlotByName(foodName)
      } else {
        for (const [slot, it] of this.inventory.slots) {
          if (FOOD_ITEMS.test(this.inventory.getItemName(it))) {
            found = { slot, item: it }
            break
          }
        }
      }
      if (!found) throw new Error('no edible food in inventory')

      const { slot: hotbarSlot, item } = await this.equipToHotbarInternal(this.inventory.getItemName(found.item))
      const itemName = this.inventory.getItemName(item)

      const before = item.count
      const consumed = this.waitForEvent(
        'inventory_update',
        () => (this.inventory.slots.get(hotbarSlot)?.count ?? 0) < before,
        4200,
      )
      // Start consuming
      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_air',
            trigger_type: 'player_input',
            block_position: { x: 0, y: 0, z: 0 },
            face: 255,
            hotbar_slot: hotbarSlot,
            hand: 'main_hand',
            held_item: item,
            player_pos: { ...this.physics.state.eye },
            click_pos: { x: 0, y: 0, z: 0 },
            block_runtime_id: 0,
            client_prediction: 'success',
            client_cooldown_state: 'off',
          },
        },
      })

      // Vanilla Bedrock eating takes 32 ticks (1.6s), sending eating_item entity events periodically
      for (let i = 0; i < 8; i++) {
        await sleep(200)
        client.queue('entity_event', {
          runtime_entity_id: client.entityId,
          event_id: 'eating_item',
          data: (item.network_id << 16) | (item.metadata ?? 0),
        })
      }

      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_release',
          actions: [],
          transaction_data: {
            action_type: 'consume',
            hotbar_slot: hotbarSlot,
            held_item: item,
            head_pos: { ...this.physics.state.eye },
            hand: 'main_hand',
          },
        },
      })

      if ((await consumed) === null) throw new Error('Server did not confirm food consumption')
      return { item: itemName, food: r2(this.food), via: 'item_use+item_release' }
    })
  }

  /** 100% Client-Side Bed Interaction via `InventoryTransaction(item_use, click_block)`. */
  sleep(position?: BlockPos): Promise<ActionResult> {
    return this.result('sleep', async () => {
      const client = this.requireClient()
      let bedPos = position
      if (!bedPos) {
        const beds = this.world.scan(this.physics.state.feet, 6, ['bed'], 3)
        if (beds.length === 0) throw new Error('no bed found within 6 blocks')
        bedPos = beds[0]!.position
      }
      const pos = { x: Math.floor(bedPos.x), y: Math.floor(bedPos.y), z: Math.floor(bedPos.z) }
      const rid = (this.world.getBlockRuntimeId(pos.x, pos.y, pos.z) ?? 0) >>> 0
      const sleeping = this.waitForEvent<BlockPos>('bed', (p) => dist3(p, pos) <= 1.1, 2500)
      this.aimAtPoint({ x: pos.x + 0.5, y: pos.y + 0.56, z: pos.z + 0.5 })
      await this.waitForEvent('tick', () => true, 250)

      client.queue('inventory_transaction', {
        transaction: {
          legacy: { legacy_request_id: 0 },
          transaction_type: 'item_use',
          actions: [],
          transaction_data: {
            action_type: 'click_block',
            trigger_type: 'player_input',
            block_position: pos,
            face: 1,
            hotbar_slot: this.inventory.selectedHotbarSlot,
            hand: 'main_hand',
            held_item: this.inventory.getHeldItem() ?? EMPTY_BEDROCK_ITEM,
            player_pos: { ...this.physics.state.eye },
            click_pos: { x: 0.5, y: 0.56, z: 0.5 },
            block_runtime_id: rid,
            client_prediction: 'success',
            client_cooldown_state: 'off',
          },
        },
      })
      if (!(await sleeping)) throw new Error('server did not confirm bed use')
      return { bed: pos, via: 'item_use:click_block' }
    })
  }

  /** 100% Client-Side Respawn via `respawn(state=2)` packet (zero commands). */
  respawn(): Promise<ActionResult> {
    return this.result('respawn', async () => {
      const client = this.requireClient()
      const waitRespawn = this.waitForEvent('respawn_ready', () => true, 3000)
      client.queue('respawn', {
        position: { ...this.physics.state.eye },
        state: 2,
        runtime_entity_id: client.entityId,
      })
      if (!(await waitRespawn)) throw new Error('respawn not confirmed')
      return {
        respawned: true,
        position: {
          x: r2(this.physics.state.feet.x),
          y: r2(this.physics.state.feet.y),
          z: r2(this.physics.state.feet.z),
        },
      }
    })
  }

  chat(message: string): Promise<ActionResult> {
    return this.result('chat', async () => {
      this.requireClient().queue('text', {
        needs_translation: false,
        category: 'authored',
        type: 'chat',
        source_name: this.username,
        message,
        xuid: '',
        platform_chat_id: '',
        has_filtered_message: false,
        filtered_message: '',
      })
      return { message }
    })
  }

  async scan(radius: number, filter?: string[]): Promise<NearbyBlock[]> {
    this.requireClient()
    return this.world.scan(this.physics.state.feet, radius, filter, 200)
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const obs = await this.observe()
    return renderVoxelScreenshot(this.world, obs, opts)
  }

  onChat(fn: (m: { username: string; message: string }) => void): void {
    this.events.on('chat', fn)
  }
}

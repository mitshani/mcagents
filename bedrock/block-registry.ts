import { createRequire } from 'node:module'
import type { VoxelBlock } from '../core/types.js'

const require = createRequire(import.meta.url)

interface RawBlockState {
  name: string
  states?: Record<string, { type: string; value: string | number | boolean }>
  version?: number
}

interface RawBlock {
  id: number
  name: string
  displayName?: string
  hardness?: number
  resistance?: number
  diggable?: boolean
  material?: string
  transparent?: boolean
  boundingBox?: string
  harvestTools?: Record<string, boolean>
}

interface RawItem {
  id: number
  name: string
  displayName?: string
  stackSize?: number
}

const LIQUID_NAMES = new Set(['water', 'flowing_water', 'lava', 'flowing_lava'])
const CLIMBABLE_NAMES = new Set([
  'ladder',
  'vine',
  'scaffolding',
  'twisting_vines',
  'weeping_vines',
  'cave_vines',
  'cave_vines_body_with_berries',
  'cave_vines_head_with_berries',
])
const NON_SOLID_PATTERNS =
  /(?:^|_)(air|sapling|flower|tulip|orchid|allium|bluet|daisy|dandelion|poppy|cornflower|lily|rose|fern|grass|short_grass|tall_grass|deadbush|dead_bush|seagrass|kelp|torch|button|pressure_plate|rail|redstone_wire|carpet|snow_layer|vine|vines|web|sugar_cane|reeds|wheat|carrots|potatoes|beetroot|stem|mushroom|nether_wart|sign|banner|lever|tripwire|flower_pot|candle|lichen|moss_carpet|hanging_roots|spore_blossom|azalea|propagule|crop|fire|soul_fire|portal)$/

/**
 * 32-bit FNV-1a hash used by Bedrock 1.19.80+ when `block_network_ids_are_hashes` is enabled.
 */
export function fnv1a32(buf: Buffer): number {
  let h = 0x811c9dc5
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i]!
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

/**
 * Canonical little-endian NBT serialization of a Bedrock block state
 * (`{ name: "minecraft:...", states: { ...sortedKeys } }`) for FNV-1a runtime ID computation.
 */
function encodeCanonicalBlockStateNbt(bs: RawBlockState, includeVersion = false): Buffer {
  const parts: Buffer[] = []
  const u8 = (v: number) => parts.push(Buffer.from([v & 0xff]))
  const i16le = (v: number) => {
    const b = Buffer.allocUnsafe(2)
    b.writeInt16LE(v, 0)
    parts.push(b)
  }
  const i32le = (v: number) => {
    const b = Buffer.allocUnsafe(4)
    b.writeInt32LE(v, 0)
    parts.push(b)
  }
  const str = (s: string) => {
    const b = Buffer.from(s, 'utf8')
    i16le(b.length)
    parts.push(b)
  }

  // TAG_Compound ""
  u8(10)
  str('')
  // TAG_String "name"
  u8(8)
  str('name')
  str(bs.name.includes(':') ? bs.name : `minecraft:${bs.name}`)
  // TAG_Compound "states" (sorted keys)
  u8(10)
  str('states')
  const states = bs.states ?? {}
  for (const k of Object.keys(states).sort()) {
    const st = states[k]!
    if (st.type === 'byte') {
      u8(1)
      str(k)
      u8(Number(st.value))
    } else if (st.type === 'int') {
      u8(3)
      str(k)
      i32le(Number(st.value))
    } else if (st.type === 'string') {
      u8(8)
      str(k)
      str(String(st.value))
    }
  }
  u8(0) // end states
  if (includeVersion && bs.version !== undefined) {
    u8(3)
    str('version')
    i32le(bs.version)
  }
  u8(0) // end root
  return Buffer.concat(parts)
}

export interface BedrockBlockInfo extends VoxelBlock {
  runtimeId: number
  harvestTools?: Record<string, boolean>
}

export class BedrockBlockRegistry {
  readonly version: string
  private readonly byHash = new Map<number, BedrockBlockInfo>()
  private readonly bySeqIndex = new Map<number, BedrockBlockInfo>()
  private readonly defaultHashByName = new Map<string, number>()
  private readonly blocksByName = new Map<string, RawBlock>()
  private readonly itemsByName = new Map<string, RawItem>()
  private readonly itemsById = new Map<number, RawItem>()
  readonly airBlock: BedrockBlockInfo

  constructor(version = '1.26.60') {
    this.version = version
    const mcDataLoader = require('minecraft-data') as (v: string) => any
    const data = mcDataLoader(`bedrock_${version}`) ?? mcDataLoader('bedrock_1.26.60')

    const rawBlocks: RawBlock[] = data.blocksArray ?? Object.values(data.blocksByName ?? {})
    for (const b of rawBlocks) {
      this.blocksByName.set(b.name, b)
    }

    const rawItems: RawItem[] = data.itemsArray ?? Object.values(data.itemsByName ?? {})
    for (const it of rawItems) {
      this.itemsByName.set(it.name, it)
      this.itemsById.set(it.id, it)
    }

    const rawStates: RawBlockState[] = data.blockStates ?? []
    for (let idx = 0; idx < rawStates.length; idx++) {
      const bs = rawStates[idx]!
      const shortName = bs.name.replace(/^minecraft:/, '')
      const meta = this.blocksByName.get(shortName)
      const h = fnv1a32(encodeCanonicalBlockStateNbt(bs, false))
      const signedH = h | 0

      const liquid = LIQUID_NAMES.has(shortName)
      const climbable = CLIMBABLE_NAMES.has(shortName)
      const isAir = shortName === 'air' || shortName === 'cave_air' || shortName === 'void_air'
      const nonSolid =
        isAir || liquid || climbable || meta?.boundingBox === 'empty' || NON_SOLID_PATTERNS.test(shortName)

      const info: BedrockBlockInfo = {
        name: shortName,
        stateId: signedH,
        runtimeId: signedH,
        solid: !nonSolid,
        transparent: Boolean(meta?.transparent ?? (isAir || liquid || nonSolid)),
        liquid,
        climbable,
        diggable: meta?.diggable ?? (!isAir && !liquid && shortName !== 'bedrock'),
        hardness: meta?.hardness ?? (isAir ? -1 : 1.0),
        material: meta?.material ?? 'default',
        boundingBox: nonSolid ? 'empty' : 'block',
        harvestTools: meta?.harvestTools,
      }

      this.byHash.set(h, info)
      this.byHash.set(signedH, info)
      this.bySeqIndex.set(idx, info)

      if (!this.defaultHashByName.has(shortName)) {
        this.defaultHashByName.set(shortName, h)
      }
    }

    // Sentinel unknown block (-2 in BDS)
    const unknownInfo: BedrockBlockInfo = {
      name: 'unknown',
      stateId: -2,
      runtimeId: -2,
      solid: true,
      transparent: false,
      liquid: false,
      climbable: false,
      diggable: false,
      hardness: -1,
      material: 'default',
      boundingBox: 'block',
    }
    this.byHash.set(-2, unknownInfo)
    this.byHash.set(-2 >>> 0, unknownInfo)

    const airHash = this.defaultHashByName.get('air') ?? 0
    this.airBlock = this.byHash.get(airHash) ?? {
      name: 'air',
      stateId: airHash | 0,
      runtimeId: airHash | 0,
      solid: false,
      transparent: true,
      liquid: false,
      climbable: false,
      diggable: false,
      hardness: -1,
      material: 'default',
      boundingBox: 'empty',
    }
  }

  resolve(runtimeId: number, useHashes = true): BedrockBlockInfo {
    if (useHashes) {
      return (
        this.byHash.get(runtimeId) ??
        this.byHash.get(runtimeId >>> 0) ??
        this.bySeqIndex.get(runtimeId) ??
        this.makeFallback(runtimeId)
      )
    }
    return (
      this.bySeqIndex.get(runtimeId) ??
      this.byHash.get(runtimeId) ??
      this.byHash.get(runtimeId >>> 0) ??
      this.makeFallback(runtimeId)
    )
  }

  getHashForName(name: string): number | undefined {
    return this.defaultHashByName.get(name.replace(/^minecraft:/, ''))
  }

  getBlockMeta(name: string): RawBlock | undefined {
    return this.blocksByName.get(name.replace(/^minecraft:/, ''))
  }

  getItemName(networkId: number): string | undefined {
    return this.itemsById.get(networkId)?.name
  }

  getItemByName(name: string): RawItem | undefined {
    return this.itemsByName.get(name.replace(/^minecraft:/, ''))
  }

  /**
   * Compute Bedrock survival break duration in ticks (20 ticks/s) from block hardness + held item.
   */
  estimateBreakTicks(block: BedrockBlockInfo, heldItemName: string | null, onGround = true, inWater = false): number {
    if (block.hardness < 0) return Infinity
    if (block.hardness === 0) return 1

    const tool = (heldItemName ?? '').replace(/^minecraft:/, '')
    const mat = block.material ?? 'default'
    let speedMultiplier = 1.0
    let canHarvest = true

    const isPickaxe = tool.endsWith('_pickaxe')
    const isAxe = tool.endsWith('_axe')
    const isShovel = tool.endsWith('_shovel')
    const isHoe = tool.endsWith('_hoe')
    const isSword = tool.endsWith('_sword')
    const isShears = tool === 'shears'

    const tierSpeed = (t: string): number => {
      if (t.startsWith('wooden_')) return 2
      if (t.startsWith('stone_')) return 4
      if (t.startsWith('iron_')) return 6
      if (t.startsWith('diamond_')) return 8
      if (t.startsWith('netherite_')) return 9
      if (t.startsWith('golden_')) return 12
      return 1
    }

    if (mat.includes('pickaxe')) {
      if (isPickaxe) speedMultiplier = tierSpeed(tool)
      else canHarvest = false
    } else if (mat.includes('shovel')) {
      if (isShovel) speedMultiplier = tierSpeed(tool)
    } else if (mat.includes('axe')) {
      if (isAxe) speedMultiplier = tierSpeed(tool)
    } else if (mat.includes('hoe')) {
      if (isHoe) speedMultiplier = tierSpeed(tool)
    } else if (block.name.includes('leaves') || block.name.includes('wool')) {
      if (isShears) speedMultiplier = block.name.includes('leaves') ? 15 : 5
    } else if (block.name === 'cobweb' || block.name === 'web') {
      if (isSword || isShears) speedMultiplier = 15
    }

    if (inWater) speedMultiplier /= 5
    if (!onGround) speedMultiplier /= 5

    const divisor = canHarvest ? 30 : 100
    const damagePerTick = speedMultiplier / block.hardness / divisor
    if (damagePerTick >= 1) return 1
    // Add 2 safety ticks so server-authoritative break check always confirms cleanly
    return Math.ceil(1 / damagePerTick) + 2
  }

  private makeFallback(runtimeId: number): BedrockBlockInfo {
    return {
      name: `block_${runtimeId}`,
      stateId: runtimeId,
      runtimeId,
      solid: true,
      transparent: false,
      liquid: false,
      climbable: false,
      diggable: true,
      hardness: 1.5,
      material: 'default',
      boundingBox: 'block',
    }
  }
}

const registryCache = new Map<string, BedrockBlockRegistry>()

export function getBedrockRegistry(version = '1.26.60'): BedrockBlockRegistry {
  let reg = registryCache.get(version)
  if (!reg) {
    reg = new BedrockBlockRegistry(version)
    registryCache.set(version, reg)
  }
  return reg
}

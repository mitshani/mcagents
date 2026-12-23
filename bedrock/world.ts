import { createRequire } from 'node:module'
const loadWorld = createRequire(import.meta.url)('prismarine-world') as (
  version: string,
) => new (generator: null) => { sync: ColumnStore }
import type { BlockPos, NearbyBlock, Vec3, VoxelWorld } from '../core/types.js'
import { BedrockBlockRegistry, type BedrockBlockInfo } from './block-registry.js'
import { decodeLevelChunkInline, decodeSubchunk } from './chunk-decoder.js'

const chunkKey = (cx: number, cz: number) => `${cx},${cz}`
// Keep signed runtime IDs intact. Bedrock section order differs from Java.
class Column {
  readonly primary = new Map<number, Int32Array>()
  readonly liquid = new Map<number, Int32Array>()
  constructor(
    private world: BedrockWorld,
    private x: number,
    private z: number,
  ) {}
  getBlockStateId(p: BlockPos) {
    return (
      this.world.getBlockRuntimeId(this.x * 16 + p.x, p.y, this.z * 16 + p.z) ?? this.world.registry.airBlock.runtimeId
    )
  }
  getBlock(p: BlockPos) {
    return { ...this.world.registry.resolve(this.getBlockStateId(p), this.world.useHashes) }
  }
}

interface ColumnStore {
  getColumn(x: number, z: number): Column | undefined
  setColumn(x: number, z: number, column: Column, save: boolean): void
  unloadColumn(x: number, z: number): void
}

function mod16(n: number): number {
  return ((n % 16) + 16) % 16
}

export class BedrockWorld implements VoxelWorld {
  readonly registry: BedrockBlockRegistry
  useHashes = true
  dimension = 0
  private readonly loadedColumns = new Set<string>()
  private readonly columns: ColumnStore
  private sectionCount = 0

  private column(cx: number, cz: number) {
    let col = this.columns.getColumn(cx, cz)
    if (!col) {
      col = new Column(this, cx, cz)
      this.columns.setColumn(cx, cz, col, false)
      this.loadedColumns.add(chunkKey(cx, cz))
    }
    return col
  }

  private store(cx: number, sy: number, cz: number, primary: Int32Array, liquid?: Int32Array) {
    const col = this.column(cx, cz)
    if (!col.primary.has(sy)) this.sectionCount++
    col.primary.set(sy, primary)
    if (liquid) col.liquid.set(sy, liquid)
    else col.liquid.delete(sy)
  }

  /** tracks requested subchunks so we don't spam duplicate requests */
  private readonly requestedColumns = new Set<string>()
  /** column highest subchunk count reported by level_chunk */
  private readonly columnMaxSubY = new Map<string, number>()

  constructor(registry: BedrockBlockRegistry) {
    this.registry = registry
    const World = loadWorld('bedrock_' + registry.version)
    this.columns = new World(null).sync
  }

  clear(): void {
    for (const key of this.loadedColumns) {
      const [x, z] = key.split(',').map(Number)
      this.columns.unloadColumn(x, z)
    }
    this.loadedColumns.clear()
    this.sectionCount = 0
    this.requestedColumns.clear()
    this.columnMaxSubY.clear()
  }

  get minY(): number {
    return this.dimension === 0 ? -64 : 0
  }

  get maxY(): number {
    return this.dimension === 0 ? 319 : this.dimension === 1 ? 127 : 255
  }

  get minSubY(): number {
    return this.dimension === 0 ? -4 : 0
  }

  getLoadedChunkCount(): number {
    return this.loadedColumns.size
  }

  getLoadedSubchunkCount(): number {
    return this.sectionCount
  }

  isLoaded(x: number, z: number): boolean {
    const cx = Math.floor(x / 16)
    const cz = Math.floor(z / 16)
    return this.loadedColumns.has(chunkKey(cx, cz))
  }

  hasSubchunk(cx: number, sy: number, cz: number): boolean {
    return !!this.columns.getColumn(cx, cz)?.primary.has(sy)
  }

  /**
   * Handle an incoming `level_chunk` packet.
   * Returns an array of subchunk Y indices to request via `subchunk_request` if the server uses subchunk mode.
   */
  handleLevelChunk(packet: {
    x: number
    z: number
    dimension?: number
    sub_chunk_count: number
    highest_subchunk_count?: number
    payload?: Buffer | Uint8Array
  }): number[] {
    const cx = packet.x
    const cz = packet.z
    const colKey = chunkKey(cx, cz)
    this.loadedColumns.add(colKey)

    const count = packet.sub_chunk_count >>> 0
    // Inline subchunks (classic / non-subchunk mode)
    if (count > 0 && count < 64 && packet.payload && packet.payload.length > 0) {
      const buf = Buffer.isBuffer(packet.payload) ? packet.payload : Buffer.from(packet.payload)
      try {
        const decoded = decodeLevelChunkInline(buf, count, this.minSubY, this.registry.airBlock.runtimeId)
        for (const [sy, layers] of decoded) {
          this.store(cx, sy, cz, layers[0]!, layers[1])
        }
        return []
      } catch {
        // Fall back to subchunk requests if inline decode fails
      }
    }

    // Subchunk request mode (BDS 1.18+ / 1.26 default: sub_chunk_count === 0 or 0xfffffffe / 0xffffffff)
    const highest =
      typeof packet.highest_subchunk_count === 'number' && packet.highest_subchunk_count > 0
        ? Math.min(20, packet.highest_subchunk_count)
        : 12
    const maxSy = this.minSubY + highest
    this.columnMaxSubY.set(colKey, maxSy)
    if (this.requestedColumns.has(colKey)) return []
    this.requestedColumns.add(colKey)

    const ys: number[] = []
    for (let sy = this.minSubY; sy <= maxSy; sy++) {
      if (!this.hasSubchunk(cx, sy, cz)) ys.push(sy)
    }
    return ys
  }

  /** Handle an incoming `subchunk` packet from `subchunk_request`. */
  handleSubchunk(packet: {
    origin: { x: number; y: number; z: number }
    entries: Array<{
      dx: number
      dy: number
      dz: number
      result: string | number
      payload?: Buffer | Uint8Array | null
    }>
  }): number {
    let decodedCount = 0
    const airRid = this.registry.airBlock.runtimeId
    for (const entry of packet.entries ?? []) {
      const cx = packet.origin.x + entry.dx
      const sy = packet.origin.y + entry.dy
      const cz = packet.origin.z + entry.dz
      this.loadedColumns.add(chunkKey(cx, cz))

      if (entry.result === 'success_all_air' || entry.result === 6) {
        const arr = new Int32Array(4096)
        arr.fill(airRid)
        this.store(cx, sy, cz, arr)
        decodedCount++
        continue
      }

      if ((entry.result === 'success' || entry.result === 1) && entry.payload && entry.payload.length > 0) {
        const buf = Buffer.isBuffer(entry.payload) ? entry.payload : Buffer.from(entry.payload)
        try {
          const dec = decodeSubchunk(buf, 0, airRid)
          this.store(cx, sy, cz, dec.layers[0]!, dec.layers[1])
          decodedCount++
        } catch {
          // Ignore malformed individual subchunk without crashing world store
        }
      }
    }
    return decodedCount
  }

  /** Apply a single `update_block` delta. */
  setBlockRuntimeId(x: number, y: number, z: number, runtimeId: number, layer = 0): BedrockBlockInfo {
    const bx = Math.floor(x)
    const by = Math.floor(y)
    const bz = Math.floor(z)
    const cx = Math.floor(bx / 16)
    const sy = Math.floor(by / 16)
    const cz = Math.floor(bz / 16)
    const key = sy
    const col = this.column(cx, cz)
    const idx = (mod16(bx) << 8) | (mod16(bz) << 4) | mod16(by)

    const map = layer === 1 ? col.liquid : col.primary
    let arr = map.get(key)
    if (!arr) {
      arr = new Int32Array(4096)
      arr.fill(this.registry.airBlock.runtimeId)
      if (layer !== 1) this.sectionCount++
      map.set(key, arr)
      this.loadedColumns.add(chunkKey(cx, cz))
    }
    arr[idx] = runtimeId | 0
    return this.registry.resolve(runtimeId, this.useHashes)
  }

  /** Apply an `update_subchunk_blocks` batch delta. */
  handleUpdateSubchunkBlocks(packet: {
    blocks?: Array<{ position: BlockPos; runtime_id: number }>
    extra?: Array<{ position: BlockPos; runtime_id: number }>
  }): void {
    for (const b of packet.blocks ?? []) {
      this.setBlockRuntimeId(b.position.x, b.position.y, b.position.z, b.runtime_id, 0)
    }
    for (const b of packet.extra ?? []) {
      this.setBlockRuntimeId(b.position.x, b.position.y, b.position.z, b.runtime_id, 1)
    }
  }

  getBlockRuntimeId(x: number, y: number, z: number): number | null {
    const bx = Math.floor(x)
    const by = Math.floor(y)
    const bz = Math.floor(z)
    if (by < this.minY || by > this.maxY) return this.registry.airBlock.runtimeId
    const cx = Math.floor(bx / 16)
    const sy = Math.floor(by / 16)
    const cz = Math.floor(bz / 16)
    const arr = this.columns.getColumn(cx, cz)?.primary.get(sy)
    if (!arr) {
      // If column is loaded and y is above highest populated subchunk, it is air
      const maxSy = this.columnMaxSubY.get(chunkKey(cx, cz))
      if (maxSy !== undefined && sy > maxSy) return this.registry.airBlock.runtimeId
      return null
    }
    const idx = (mod16(bx) << 8) | (mod16(bz) << 4) | mod16(by)
    return arr[idx]!
  }

  getBlock(x: number, y: number, z: number): BedrockBlockInfo | null {
    const rid = this.getBlockRuntimeId(x, y, z)
    if (rid === null) return null
    return this.registry.resolve(rid, this.useHashes)
  }

  isSolid(x: number, y: number, z: number): boolean {
    const b = this.getBlock(x, y, z)
    return b ? b.solid : false
  }

  isLiquid(x: number, y: number, z: number): boolean {
    const bx = Math.floor(x)
    const by = Math.floor(y)
    const bz = Math.floor(z)
    const b = this.getBlock(bx, by, bz)
    if (b?.liquid) return true
    const arr = this.columns.getColumn(Math.floor(bx / 16), Math.floor(bz / 16))?.liquid.get(Math.floor(by / 16))
    if (!arr) return false
    const rid = arr[(mod16(bx) << 8) | (mod16(bz) << 4) | mod16(by)]!
    return this.registry.resolve(rid, this.useHashes).liquid
  }

  /** Find the highest solid surface Y at (x, z) near hintY (useful for spawn/navigation). */
  getSurfaceY(x: number, z: number, hintY = 128): number | null {
    const bx = Math.floor(x)
    const bz = Math.floor(z)
    const startY = Math.min(this.maxY, Math.max(this.minY, Math.floor(hintY) + 32))
    for (let y = startY; y >= this.minY; y--) {
      const b = this.getBlock(bx, y, bz)
      if (b && b.solid) return y + 1
    }
    return null
  }

  /** 3D DDA voxel raycast from origin along unit direction up to maxDistance. */
  raycast(
    origin: Vec3,
    direction: Vec3,
    maxDistance = 64,
  ): { position: BlockPos; face: Vec3; block: BedrockBlockInfo; hit: Vec3 } | null {
    const len = Math.hypot(direction.x, direction.y, direction.z)
    if (len < 1e-8) return null
    const dx = direction.x / len
    const dy = direction.y / len
    const dz = direction.z / len

    let bx = Math.floor(origin.x)
    let by = Math.floor(origin.y)
    let bz = Math.floor(origin.z)

    const stepX = dx >= 0 ? 1 : -1
    const stepY = dy >= 0 ? 1 : -1
    const stepZ = dz >= 0 ? 1 : -1

    const tDeltaX = Math.abs(dx) < 1e-8 ? Infinity : Math.abs(1 / dx)
    const tDeltaY = Math.abs(dy) < 1e-8 ? Infinity : Math.abs(1 / dy)
    const tDeltaZ = Math.abs(dz) < 1e-8 ? Infinity : Math.abs(1 / dz)

    let tMaxX = Math.abs(dx) < 1e-8 ? Infinity : (dx > 0 ? bx + 1 - origin.x : origin.x - bx) * tDeltaX
    let tMaxY = Math.abs(dy) < 1e-8 ? Infinity : (dy > 0 ? by + 1 - origin.y : origin.y - by) * tDeltaY
    let tMaxZ = Math.abs(dz) < 1e-8 ? Infinity : (dz > 0 ? bz + 1 - origin.z : origin.z - bz) * tDeltaZ

    let t = 0
    let face: Vec3 = { x: 0, y: 1, z: 0 }

    while (t <= maxDistance) {
      const b = this.getBlock(bx, by, bz)
      if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') {
        return {
          position: { x: bx, y: by, z: bz },
          face,
          block: b,
          hit: { x: origin.x + dx * t, y: origin.y + dy * t, z: origin.z + dz * t },
        }
      }

      if (tMaxX < tMaxY && tMaxX < tMaxZ) {
        t = tMaxX
        tMaxX += tDeltaX
        bx += stepX
        face = { x: -stepX, y: 0, z: 0 }
      } else if (tMaxY < tMaxZ) {
        t = tMaxY
        tMaxY += tDeltaY
        by += stepY
        face = { x: 0, y: -stepY, z: 0 }
      } else {
        t = tMaxZ
        tMaxZ += tDeltaZ
        bz += stepZ
        face = { x: 0, y: 0, z: -stepZ }
      }
    }
    return null
  }

  scan(origin: Vec3, radius: number, filter?: string[], maxResults = 200): NearbyBlock[] {
    const r = Math.min(Math.max(1, Math.floor(radius)), 48)
    const ox = Math.floor(origin.x)
    const oy = Math.floor(origin.y)
    const oz = Math.floor(origin.z)
    const normFilter = filter?.map((f) => f.replace(/^minecraft:/, ''))
    const matches = (name: string) => !normFilter?.length || normFilter.some((f) => name === f || name.includes(f))

    const found: NearbyBlock[] = []
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (!this.isLoaded(ox + dx, oz + dz)) continue
        for (let dy = -r; dy <= r; dy++) {
          const distSq = dx * dx + dy * dy + dz * dz
          if (distSq > r * r) continue
          const bx = ox + dx
          const by = oy + dy
          const bz = oz + dz
          const block = this.getBlock(bx, by, bz)
          if (!block || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') continue
          if (!matches(block.name)) continue
          found.push({
            position: { x: bx, y: by, z: bz },
            name: block.name,
            distance: Math.round(Math.sqrt(distSq) * 100) / 100,
            hardness: block.hardness,
          })
        }
      }
    }
    return found.sort((a, b) => a.distance - b.distance).slice(0, maxResults)
  }

  /** Subchunk Y indices still missing around `(cx, cz)` within `chunkRadius`. */
  getMissingSubchunksAround(
    centerX: number,
    centerZ: number,
    chunkRadius = 3,
  ): Array<{ cx: number; sy: number; cz: number }> {
    const ccx = Math.floor(centerX / 16)
    const ccz = Math.floor(centerZ / 16)
    const missing: Array<{ cx: number; sy: number; cz: number }> = []
    for (let dx = -chunkRadius; dx <= chunkRadius; dx++) {
      for (let dz = -chunkRadius; dz <= chunkRadius; dz++) {
        const cx = ccx + dx
        const cz = ccz + dz
        const maxSy = this.columnMaxSubY.get(chunkKey(cx, cz)) ?? 8
        for (let sy = this.minSubY; sy <= maxSy; sy++) {
          if (!this.hasSubchunk(cx, sy, cz)) {
            missing.push({ cx, sy, cz })
          }
        }
      }
    }
    return missing
  }
}

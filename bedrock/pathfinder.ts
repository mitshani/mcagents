import type { BlockPos, MoveOptions, Vec3 } from '../core/types.js'
import type { BedrockWorld } from './world.js'

export interface PathNode {
  x: number
  y: number
  z: number
  action: 'walk' | 'jump' | 'fall' | 'swim' | 'dig' | 'pillar'
  /** Blocks that must be broken before stepping into this node */
  breakBlocks?: BlockPos[]
  /** Block that must be placed beneath this node (bridging/pillaring) */
  placeBlock?: BlockPos
}

interface AStarEntry {
  key: string
  x: number
  y: number
  z: number
  g: number
  f: number
  action: PathNode['action']
  breakBlocks?: BlockPos[]
  placeBlock?: BlockPos
  parent?: AStarEntry
}

class MinHeap {
  private items: AStarEntry[] = []
  get size(): number {
    return this.items.length
  }
  push(item: AStarEntry): void {
    this.items.push(item)
    let i = this.items.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.items[p]!.f <= this.items[i]!.f) break
      const tmp = this.items[p]!
      this.items[p] = this.items[i]!
      this.items[i] = tmp
      i = p
    }
  }
  pop(): AStarEntry | undefined {
    const top = this.items[0]
    const last = this.items.pop()
    if (this.items.length > 0 && last) {
      this.items[0] = last
      let i = 0
      const len = this.items.length
      while (true) {
        const l = i * 2 + 1
        const r = l + 1
        let smallest = i
        if (l < len && this.items[l]!.f < this.items[smallest]!.f) smallest = l
        if (r < len && this.items[r]!.f < this.items[smallest]!.f) smallest = r
        if (smallest === i) break
        const tmp = this.items[i]!
        this.items[i] = this.items[smallest]!
        this.items[smallest] = tmp
        i = smallest
      }
    }
    return top
  }
}

const posKey = (x: number, y: number, z: number) => `${x},${y},${z}`
const CARDINALS: Array<[number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
]
const DIAGONALS: Array<[number, number]> = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
]

/**
 * Fast 3D A* pathfinder over decoded Bedrock chunks.
 * Supports flat walking, 1-block jumps, safe drops (up to 3 blocks), swimming,
 * digging through breakable blocks (`dig: true`), and pillaring/bridging (`place: true`).
 */
export function findBedrockPath(
  world: BedrockWorld,
  start: Vec3,
  goal: Vec3,
  opts: MoveOptions & { maxNodes?: number; hasScaffoldBlocks?: boolean } = {},
): PathNode[] | null {
  const sx = Math.floor(start.x)
  const sy = Math.floor(start.y)
  const sz = Math.floor(start.z)
  const gx = Math.floor(goal.x)
  const gy = Math.floor(goal.y)
  const gz = Math.floor(goal.z)
  const range = Math.max(0.5, opts.range ?? 1.0)
  const allowDig = opts.dig ?? false
  const allowPlace = Boolean(opts.place && opts.hasScaffoldBlocks)
  const maxNodes = opts.maxNodes ?? 4500

  const isPassable = (x: number, y: number, z: number): boolean => {
    const b = world.getBlock(x, y, z)
    if (!b) return true // allow stepping toward unloaded boundary cautiously
    if (b.name === 'lava' || b.name === 'flowing_lava' || b.name === 'cactus' || b.name === 'fire') return false
    return !b.solid
  }

  const isDiggable = (x: number, y: number, z: number): boolean => {
    const b = world.getBlock(x, y, z)
    return Boolean(b && b.solid && b.diggable && b.hardness >= 0 && b.hardness < 30)
  }

  const isStandable = (x: number, y: number, z: number): boolean => {
    const below = world.getBlock(x, y - 1, z)
    if (!below) return false
    if (below.name === 'lava' || below.name === 'flowing_lava' || below.name === 'cactus') return false
    return below.solid || below.liquid || world.isLiquid(x, y, z)
  }

  const heuristic = (x: number, y: number, z: number): number => {
    const dx = Math.abs(x - gx)
    const dy = Math.abs(y - gy)
    const dz = Math.abs(z - gz)
    return Math.hypot(dx, dz) + dy * 1.35
  }

  const open = new MinHeap()
  const gScore = new Map<string, number>()
  const closed = new Set<string>()

  const startEntry: AStarEntry = {
    key: posKey(sx, sy, sz),
    x: sx,
    y: sy,
    z: sz,
    g: 0,
    f: heuristic(sx, sy, sz),
    action: 'walk',
  }
  open.push(startEntry)
  gScore.set(startEntry.key, 0)

  let best: AStarEntry = startEntry
  let bestDist = Math.hypot(sx - gx, sy - gy, sz - gz)
  let expanded = 0

  const pushNeighbor = (
    cur: AStarEntry,
    nx: number,
    ny: number,
    nz: number,
    cost: number,
    action: PathNode['action'],
    breakBlocks?: BlockPos[],
    placeBlock?: BlockPos,
  ) => {
    const k = posKey(nx, ny, nz)
    if (closed.has(k)) return
    const ng = cur.g + cost
    if (ng >= (gScore.get(k) ?? Infinity)) return
    gScore.set(k, ng)
    open.push({
      key: k,
      x: nx,
      y: ny,
      z: nz,
      g: ng,
      f: ng + heuristic(nx, ny, nz),
      action,
      breakBlocks,
      placeBlock,
      parent: cur,
    })
  }

  while (open.size > 0 && expanded < maxNodes) {
    const cur = open.pop()!
    if (closed.has(cur.key)) continue
    closed.add(cur.key)
    expanded++

    const d = Math.hypot(cur.x + 0.5 - goal.x, cur.y - goal.y, cur.z + 0.5 - goal.z)
    if (d < bestDist) {
      bestDist = d
      best = cur
    }
    if (d <= range) {
      return reconstruct(cur)
    }

    // 1. Cardinal moves (walk, jump up 1, drop down 1..3, swim, dig-through, bridge)
    for (const [dx, dz] of CARDINALS) {
      const nx = cur.x + dx
      const nz = cur.z + dz
      if (!world.isLoaded(nx, nz)) continue

      const inWater = world.isLiquid(nx, cur.y, nz)

      // Flat walk / swim
      if (isPassable(nx, cur.y, nz) && isPassable(nx, cur.y + 1, nz)) {
        if (isStandable(nx, cur.y, nz)) {
          pushNeighbor(cur, nx, cur.y, nz, inWater ? 2.2 : 1.0, inWater ? 'swim' : 'walk')
        } else {
          // Check safe drop down 1..3 blocks
          let landed = false
          for (let drop = 1; drop <= 3; drop++) {
            const dy = cur.y - drop
            if (!isPassable(nx, dy, nz)) break
            if (isStandable(nx, dy, nz)) {
              pushNeighbor(cur, nx, dy, nz, 1.0 + drop * 0.45, 'fall')
              landed = true
              break
            }
          }
          // Bridge across gap if allowed
          if (!landed && allowPlace && !world.isSolid(nx, cur.y - 1, nz)) {
            pushNeighbor(cur, nx, cur.y, nz, 3.2, 'pillar', undefined, { x: nx, y: cur.y - 1, z: nz })
          }
        }
      }

      // Jump up 1 block
      if (
        isPassable(cur.x, cur.y + 2, cur.z) &&
        isPassable(nx, cur.y + 1, nz) &&
        isPassable(nx, cur.y + 2, nz) &&
        isStandable(nx, cur.y + 1, nz)
      ) {
        pushNeighbor(cur, nx, cur.y + 1, nz, 1.6, 'jump')
      }

      // Dig through 1x2 obstacle
      if (allowDig && isStandable(nx, cur.y, nz)) {
        const toBreak: BlockPos[] = []
        let ok = true
        for (const yy of [cur.y, cur.y + 1]) {
          if (!isPassable(nx, yy, nz)) {
            if (isDiggable(nx, yy, nz)) toBreak.push({ x: nx, y: yy, z: nz })
            else ok = false
          }
        }
        if (ok && toBreak.length > 0) {
          pushNeighbor(cur, nx, cur.y, nz, 1.0 + toBreak.length * 4.5, 'dig', toBreak)
        }
      }
    }

    // 2. Diagonal flat moves (only if both adjacent corners are clear so hitbox never clips)
    for (const [dx, dz] of DIAGONALS) {
      const nx = cur.x + dx
      const nz = cur.z + dz
      if (!world.isLoaded(nx, nz)) continue
      if (
        isPassable(nx, cur.y, nz) &&
        isPassable(nx, cur.y + 1, nz) &&
        isPassable(cur.x + dx, cur.y, cur.z) &&
        isPassable(cur.x + dx, cur.y + 1, cur.z) &&
        isPassable(cur.x, cur.y, cur.z + dz) &&
        isPassable(cur.x, cur.y + 1, cur.z + dz) &&
        isStandable(nx, cur.y, nz)
      ) {
        pushNeighbor(cur, nx, cur.y, nz, 1.42, 'walk')
      }
    }

    // 3. Swim up / pillar straight up
    if (world.isLiquid(cur.x, cur.y, cur.z) && isPassable(cur.x, cur.y + 2, cur.z)) {
      pushNeighbor(cur, cur.x, cur.y + 1, cur.z, 2.0, 'swim')
    } else if (allowPlace && isPassable(cur.x, cur.y + 2, cur.z) && world.isSolid(cur.x, cur.y - 1, cur.z)) {
      pushNeighbor(cur, cur.x, cur.y + 1, cur.z, 3.8, 'pillar', undefined, { x: cur.x, y: cur.y, z: cur.z })
    }
  }

  // Return best partial progress if we made meaningful headway toward goal
  if (best !== startEntry && bestDist < Math.hypot(sx - gx, sy - gy, sz - gz) - 0.5) {
    return reconstruct(best)
  }
  return null
}

function reconstruct(end: AStarEntry): PathNode[] {
  const out: PathNode[] = []
  let cur: AStarEntry | undefined = end
  while (cur) {
    out.push({
      x: cur.x,
      y: cur.y,
      z: cur.z,
      action: cur.action,
      breakBlocks: cur.breakBlocks,
      placeBlock: cur.placeBlock,
    })
    cur = cur.parent
  }
  out.reverse()
  // Drop start node
  return out.slice(1)
}

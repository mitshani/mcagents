import type { ActionResult, BlockPos, PlayerDriver, Vec3 } from './types.js'

const distance = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const short = (s: string) => s.replace(/^minecraft:/, '')
async function must(action: Promise<ActionResult>) {
  const result = await action
  if (!result.ok) throw new Error(result.error ?? result.action + ' failed')
  return result.detail
}
async function near(d: PlayerDriver, pos: Vec3, range = 3) {
  if (distance((await d.observe()).position, pos) > range) await must(d.moveTo(pos, { range, dig: false }))
}
async function count(d: PlayerDriver, item: string) {
  return (await d.observe()).inventory.reduce((n, i) => n + (short(i.name) === short(item) ? i.count : 0), 0)
}
async function gather(d: PlayerDriver, block: string, limit = 8, drop = block, vein = false) {
  const mined: BlockPos[] = []
  const start = await count(d, drop)
  while (mined.length < Math.min(64, limit)) {
    const candidates = await d.scan(16, [block])
    const next = candidates.find(
      (b) =>
        short(b.name) === short(block) &&
        (!vein || !mined.length || mined.some((p) => distance(p, b.position) <= Math.sqrt(3))),
    )
    if (!next) break
    await near(d, next.position)
    const tool = /log|wood|planks/.test(block) ? 'axe' : /dirt|sand|gravel|snow/.test(block) ? 'shovel' : 'pickaxe'
    const items = (await d.observe()).inventory
    const best = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden']
      .map((m) => m + '_' + tool)
      .find((t) => items.some((i) => short(i.name) === t))
    if (best) await must(d.equip(best))
    await must(d.dig(next.position))
    mined.push(next.position)
    await near(d, next.position, 1)
  }
  return { mined, collected: (await count(d, drop)) - start, drop }
}

type Placement = { block: string; position: BlockPos }
async function build(d: PlayerDriver, plan: Placement[], scaffold = 'dirt') {
  if (plan.length > 512) throw new Error('plan exceeds 512 blocks')
  const world = d.getWorld?.()
  if (!world) throw new Error('no terrain')
  const placed: Placement[] = []
  for (const step of [...plan].sort((a, b) => a.position.y - b.position.y)) {
    const { x, y, z } = step.position
    await near(d, step.position)
    if (world.getBlock(x, y, z)?.name === short(step.block)) continue
    const stack = [step]
    if (
      ![
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ].some(([dx, dz]) => world.getBlock(x + dx, y, z + dz)?.solid) &&
      !world.getBlock(x, y + 1, z)?.solid
    ) {
      for (let h = y - 1; !world.getBlock(x, h, z)?.solid; h--) {
        if (y - h > 12 || !world.getBlock(x, h, z)) throw new Error('no loaded scaffold support within 12 blocks')
        stack.push({ block: scaffold, position: { x, y: h, z } })
      }
    }
    for (const s of stack.reverse()) {
      await near(d, s.position)
      await must(d.place(s.block, s.position))
      placed.push(s)
    }
  }
  return placed
}

type Recipe = { yield: number; inputs: Record<string, number>; table?: boolean }
const recipes: Record<string, Recipe> = {
  oak_planks: { yield: 4, inputs: { oak_log: 1 } },
  stick: { yield: 4, inputs: { oak_planks: 2 } },
  crafting_table: { yield: 1, inputs: { oak_planks: 4 } },
  wooden_pickaxe: { yield: 1, inputs: { oak_planks: 3, stick: 2 }, table: true },
  stone_pickaxe: { yield: 1, inputs: { cobblestone: 3, stick: 2 }, table: true },
  furnace: { yield: 1, inputs: { cobblestone: 8 }, table: true },
  chest: { yield: 1, inputs: { oak_planks: 8 }, table: true },
}
async function craftTree(d: PlayerDriver, item: string, amount = 1, extra: Record<string, Recipe> = {}) {
  const book = { ...recipes, ...extra }
  const steps: string[] = []
  async function ensure(name: string, needed: number, path: string[]) {
    const missing = needed - (await count(d, name))
    if (missing <= 0) return
    if (path.includes(name) || path.length > 16) throw new Error('cyclic or too deep recipe: ' + name)
    const recipe = book[name]
    if (!recipe) throw new Error('missing ' + missing + ' ' + name)
    const next = [...path, name]
    if (recipe.table && !(await d.scan(4, ['crafting_table'])).length) {
      await ensure('crafting_table', 1, next)
      const { x, y, z } = (await d.observe()).position
      const floor = (await d.scan(4)).find(
        ({ position: p }) =>
          p.y === Math.floor(y) - 1 &&
          Math.hypot(x - p.x - 0.5, z - p.z - 0.5) > 1 &&
          d.getWorld?.()?.getBlock(p.x, p.y + 1, p.z)?.name === 'air',
      )
      if (!floor) throw new Error('no space for crafting table')
      await must(d.place('crafting_table', { ...floor.position, y: floor.position.y + 1 }))
    }
    const batches = Math.ceil(missing / recipe.yield)
    for (const [input, n] of Object.entries(recipe.inputs)) await ensure(input, n * batches, next)
    await must(d.craft(name, missing))
    steps.push(name)
  }
  await ensure(item, amount, [])
  return steps
}

export const skills = Object.freeze({
  gather,
  mineVein: (d: PlayerDriver, block: string, n = 16, drop = block) => gather(d, block, n, drop, true),
  build,
  craftTree,
  async resources(d: PlayerDriver, filter: string[], radius = 12) {
    const blocks = await d.scan(radius, filter)
    const summary = new Map<string, { count: number; nearest: BlockPos }>()
    for (const b of blocks) {
      const v = summary.get(b.name) ?? { count: 0, nearest: b.position }
      v.count++
      summary.set(b.name, v)
    }
    return Object.fromEntries(summary)
  },
  async threats(d: PlayerDriver, radius = 16) {
    return (await d.observe()).entities.filter((e) => e.hostile && e.distance <= radius)
  },
  async slice(d: PlayerDriver, y: number, radius = 8) {
    return (await d.scan(radius)).filter((b) => b.position.y === y)
  },
  async combat(d: PlayerDriver, id: string | number) {
    const e = (await d.observe()).entities.find((e) => String(e.id) === String(id))
    if (!e) throw new Error('target unavailable')
    await near(d, e.position, 2)
    return must(d.attack(id))
  },
  async flee(d: PlayerDriver, from: Vec3, blocks = 8) {
    const p = (await d.observe()).position
    const scale = blocks / (Math.hypot(p.x - from.x, p.z - from.z) || 1)
    return must(
      d.moveTo(
        { x: p.x + (p.x - from.x) * scale, y: p.y, z: p.z + (p.z - from.z) * scale },
        { sprint: true, dig: false },
      ),
    )
  },
  eatBest: (d: PlayerDriver) => must(d.eat()),
  async containerTransfer(d: PlayerDriver, opts: Parameters<NonNullable<PlayerDriver['containerTransfer']>>[0]) {
    if (!d.containerTransfer) throw new Error('containers unavailable')
    await near(d, opts.position)
    return must(d.containerTransfer(opts))
  },
  async smelt(d: PlayerDriver, position: BlockPos, input: string, fuel = 'coal', amount = 1) {
    if (!d.smelt) throw new Error('smelting unavailable for ' + d.edition)
    await near(d, position)
    return must(d.smelt(position, input, fuel, amount))
  },
})

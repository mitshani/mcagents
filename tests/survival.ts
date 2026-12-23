import type { PlayerDriver } from '../core/types.js'
export async function survival(bot: PlayerDriver, port: number) {
  let failures = 0
  function check(name: string, ok: boolean, detail?: unknown) {
    if (!ok) failures++
    console.log(ok ? 'PASS' : 'FAIL', name, JSON.stringify(detail)?.slice(0, 350))
  }
  try {
    const username = process.env.MC_NAME ?? 'Surv' + Math.floor(Math.random() * 10000)
    await bot.connect({
      host: process.env.MC_HOST ?? '127.0.0.1',
      port: Number(process.env.MC_PORT ?? port),
      username,
      version: process.env.MC_VERSION,
      offline: true,
      timeoutMs: 30000,
    })
    const me = await bot.observe()
    check('spawn', me.connected && me.position.y < 400, [me.position, me.gamemode, me.loadedChunks])
    const chest =
      process.env.MC_FIXTURE === '1' && !process.env.MC_HOST
        ? await (await import('./fixture.js')).fixture(me)
        : undefined
    const blocks = await bot.scan(5)
    check('scan', blocks.length > 0, blocks.slice(0, 3))
    const frame = await bot.screenshot({ width: 160, height: 120, mode: 'top_down' })
    check('png', frame.base64.startsWith('iVBOR'), frame.ms)
    const { x, y, z } = me.position
    const move = await bot.moveTo({ x: x + 3, y, z }, { timeoutMs: 6000, dig: false, range: 0.45 })
    check('move', move.ok, move)
    if (!chest) return
    if (process.env.MC_BED === '1') {
      const pos = { ...chest, x: chest.x + 2 }
      if (bot.edition !== 'java') {
        const untilBed = Date.now() + 3500
        while (Date.now() < untilBed && !(await bot.observe()).inventory.some((i) => i.name.includes('bed')))
          await new Promise((r) => setTimeout(r, 50))
        const placeBed = await bot.place('bed', { ...chest, x: chest.x + 2, z: chest.z - 1 })
        check('place bed', placeBed.ok, placeBed)
      }
      const beds = await bot.scan(5, ['bed'])
      console.log('beds', beds.slice(0, 3))
      const bedPos = beds.find((b) => b.name === 'bed' || b.name.endsWith('_bed'))?.position ?? pos
      const bed = await bot.sleep(bedPos)
      check('bed', bed.ok, [bed, bedPos])
      return
    }
    const target = { x: chest.x, y: chest.y, z: chest.z - 1 }
    const read = () => bot.getWorld?.()?.getBlock(target.x, target.y, target.z)?.name
    const count = async (name: string) =>
      (await bot.observe()).inventory
        .filter((i) => i.name.replace(/^minecraft:/, '') === name)
        .reduce((n, i) => n + i.count, 0)
    const before = await count('dirt')
    const dug = await bot.dig(target)
    check('dig', dug.ok && read() === 'air', [dug, read()])
    await bot.moveTo({ x: target.x + 0.5, y, z: target.z + 0.5 }, { range: 0.5, dig: false, timeoutMs: 3000 })
    const until = Date.now() + 3000
    while ((await count('dirt')) <= before && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
    check('pickup', (await count('dirt')) > before, [before, await count('dirt')])
    await bot.moveTo({ x: target.x + 0.5, y, z: target.z - 0.5 }, { range: 0.45, dig: false, timeoutMs: 3000 })
    const placement = { ...target, x: target.x - 1, z: target.z - 1 }
    const placed = await bot.place('dirt', placement)
    check(
      'place',
      placed.ok && bot.getWorld?.()?.getBlock(placement.x, placement.y, placement.z)?.name === 'dirt',
      placed,
    )
    const crafted = await bot.craft('oak_planks', 4)
    check('craft', crafted.ok && (await count('oak_planks')) >= 4, crafted)
    const equipped = await bot.equip('stick')
    check('equip', equipped.ok && !!(await bot.observe()).heldItem?.name.includes('stick'), equipped)
    const sticks = await count('stick')
    const dropped = await bot.drop('stick', 1)
    check('drop', dropped.ok && (await count('stick')) === sticks - 1, dropped)
    for (const direction of ['deposit', 'withdraw'] as const) {
      const n = await count('dirt')
      const transfer = await bot.containerTransfer!({ position: chest, item: 'dirt', direction, count: 1 })
      check(direction, transfer.ok && (await count('dirt')) === n + (direction === 'deposit' ? -1 : 1), transfer)
    }
    const cow = (await bot.observe()).entities
      .filter((e) => e.name.includes('cow'))
      .sort((a, b) => a.distance - b.distance)[0]
    if (cow && cow.distance > 2.8) await bot.moveTo(cow.position, { dig: false, range: 2, timeoutMs: 4000 })
    const hit = cow && (await bot.attack(cow.id))
    check('attack damage', !!hit?.ok, hit)
    const food = await count('cooked_beef')
    const ate = await bot.eat('cooked_beef')
    check('eat', ate.ok && (await count('cooked_beef')) < food, [ate, (await bot.observe()).food])
    const pick = await bot.craft('wooden_pickaxe', 1)
    check('3x3', pick.ok && (await count('wooden_pickaxe')) > 0, pick)
    if (process.env.MC_SMELT === '1') {
      const result = await bot.smelt!({ ...chest, z: chest.z - 4 }, 'cobblestone', 'coal', 1)
      check('smelt', result.ok && (await count('stone')) > 0, result)
    }
  } catch (e) {
    console.error(e)
    failures++
  } finally {
    await bot.disconnect()
    process.exit(failures ? 1 : 0)
  }
}

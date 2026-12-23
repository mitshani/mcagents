import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Observation, ScreenshotOptions, ScreenshotResult, Vec3, VoxelBlock, VoxelWorld } from '../core/types.js'
import { encodePng } from './png.js'

type RGB = [number, number, number]

const BLOCK_COLORS: Record<string, RGB> = {
  grass_block: [95, 159, 53],
  dirt: [134, 96, 67],
  coarse_dirt: [119, 85, 59],
  podzol: [122, 87, 57],
  stone: [125, 125, 125],
  cobblestone: [115, 115, 115],
  deepslate: [80, 80, 86],
  granite: [154, 107, 89],
  diorite: [188, 188, 188],
  andesite: [136, 136, 136],
  sand: [219, 207, 163],
  red_sand: [190, 102, 33],
  sandstone: [216, 203, 155],
  red_sandstone: [181, 97, 31],
  gravel: [131, 127, 126],
  clay: [160, 166, 179],
  bedrock: [52, 52, 52],
  water: [44, 108, 212],
  flowing_water: [44, 108, 212],
  lava: [232, 92, 24],
  flowing_lava: [232, 92, 24],
  oak_log: [108, 84, 52],
  spruce_log: [62, 42, 24],
  birch_log: [214, 211, 202],
  jungle_log: [91, 71, 35],
  acacia_log: [103, 97, 87],
  dark_oak_log: [60, 46, 26],
  oak_planks: [162, 130, 78],
  spruce_planks: [114, 84, 48],
  birch_planks: [192, 175, 121],
  oak_leaves: [58, 122, 38],
  spruce_leaves: [46, 86, 52],
  birch_leaves: [78, 128, 56],
  jungle_leaves: [48, 118, 28],
  acacia_leaves: [76, 126, 36],
  dark_oak_leaves: [44, 96, 28],
  crafting_table: [154, 104, 62],
  furnace: [112, 112, 112],
  chest: [164, 116, 46],
  barrel: [134, 100, 62],
  coal_ore: [96, 96, 96],
  iron_ore: [148, 134, 122],
  gold_ore: [176, 158, 86],
  diamond_ore: [84, 184, 188],
  emerald_ore: [64, 176, 98],
  redstone_ore: [158, 78, 78],
  lapis_ore: [68, 92, 168],
  copper_ore: [146, 124, 104],
  terracotta: [152, 94, 68],
  orange_terracotta: [162, 84, 38],
  red_terracotta: [143, 61, 47],
  yellow_terracotta: [186, 133, 35],
  white_terracotta: [210, 178, 161],
  light_gray_terracotta: [135, 107, 98],
  brown_terracotta: [77, 51, 36],
  snow: [242, 248, 250],
  snow_block: [242, 248, 250],
  ice: [146, 186, 242],
  packed_ice: [141, 180, 240],
  cactus: [78, 126, 42],
  netherrack: [112, 46, 46],
  obsidian: [28, 18, 42],
  glass: [195, 224, 232],
  bricks: [150, 88, 72],
  torch: [246, 206, 78],
  deadbush: [136, 102, 54],
  short_grass: [96, 152, 52],
  tall_grass: [96, 152, 52],
}

function colorForBlock(name: string): RGB {
  const short = name.replace(/^minecraft:/, '')
  const exact = BLOCK_COLORS[short]
  if (exact) return exact
  if (short.includes('leaves')) return [56, 118, 40]
  if (short.includes('log') || short.includes('wood')) return [106, 82, 50]
  if (short.includes('planks')) return [162, 130, 78]
  if (short.includes('ore')) return [134, 134, 142]
  if (short.includes('terracotta')) return [156, 98, 66]
  if (short.includes('wool')) return [218, 218, 218]
  if (short.includes('concrete')) return [176, 176, 182]
  if (short.includes('bed')) return [188, 52, 48]
  if (short.includes('flower') || short.includes('poppy') || short.includes('tulip')) return [224, 86, 86]
  if (short.includes('dandelion')) return [236, 210, 56]
  if (short.includes('sand')) return [214, 198, 154]
  if (short.includes('stone') || short.includes('brick')) return [124, 124, 128]
  if (short.includes('water')) return [44, 108, 212]
  if (short.includes('lava')) return [232, 92, 24]
  if (short.includes('element_') || short.includes('compound_') || short.includes('chemistry')) return [82, 196, 212]
  // Deterministic muted hash color for any other block
  let h = 2166136261
  for (let i = 0; i < short.length; i++) h = Math.imul(h ^ short.charCodeAt(i), 16777619)
  return [90 + (h & 0x6f), 90 + ((h >> 8) & 0x6f), 90 + ((h >> 16) & 0x6f)]
}

function setPixel(
  buf: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255,
) {
  if (x < 0 || y < 0 || x >= w || y >= h) return
  const idx = (y * w + x) * 4
  if (a === 255) {
    buf[idx] = r
    buf[idx + 1] = g
    buf[idx + 2] = b
    buf[idx + 3] = 255
  } else {
    const af = a / 255
    const inv = 1 - af
    buf[idx] = Math.round(r * af + buf[idx]! * inv)
    buf[idx + 1] = Math.round(g * af + buf[idx + 1]! * inv)
    buf[idx + 2] = Math.round(b * af + buf[idx + 2]! * inv)
    buf[idx + 3] = 255
  }
}

function drawRect(
  buf: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
  a = 255,
) {
  for (let y = Math.floor(y0); y < Math.floor(y0 + rh); y++) {
    for (let x = Math.floor(x0); x < Math.floor(x0 + rw); x++) {
      setPixel(buf, w, h, x, y, r, g, b, a)
    }
  }
}

function isAir(b: VoxelBlock | null): boolean {
  return !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air'
}

/**
 * Pure client-side headless screenshot renderer from any edition's decoded `VoxelWorld`.
 *
 * Modes:
 * - `first_person` (default): 3D DDA voxel raycaster from player eye with directional face
 *   shading, sky gradient, atmospheric distance fog, water tint, entity markers, crosshair & HUD.
 * - `third_person`: elevated chase camera 4.5 blocks behind player showing player avatar + world.
 * - `top_down`: fast high-contrast heightmap + block-color tactical radar with entity/player blips.
 * - `isometric`: 3D orthographic isometric cutaway centered on the player.
 */
export async function renderVoxelScreenshot(
  world: VoxelWorld | null,
  obs: Observation,
  opts: ScreenshotOptions = {},
): Promise<ScreenshotResult> {
  const started = Date.now()
  const mode = opts.mode ?? 'first_person'
  const width = Math.min(Math.max(160, opts.width ?? 480), 960)
  const height = Math.min(Math.max(120, opts.height ?? 270), 540)
  const maxDistance = Math.min(Math.max(16, opts.maxDistance ?? 48), 96)
  const rgba = new Uint8Array(width * height * 4)

  if (mode === 'top_down') {
    renderTopDown(rgba, width, height, world, obs)
  } else if (mode === 'isometric') {
    renderIsometric(rgba, width, height, world, obs)
  } else {
    render3D(rgba, width, height, world, obs, mode === 'third_person', opts.fov ?? 75, maxDistance)
  }

  // Draw crisp minimal HUD: health bar (red), food bar (amber), crosshair
  const barW = Math.min(110, Math.floor(width * 0.24))
  const barH = 7
  const pad = 10
  const hpPct = Math.max(0, Math.min(1, (obs.health ?? 20) / 20))
  drawRect(rgba, width, height, pad - 1, height - pad - barH - 1, barW + 2, barH + 2, 16, 16, 20, 200)
  drawRect(rgba, width, height, pad, height - pad - barH, Math.round(barW * hpPct), barH, 224, 52, 52, 235)

  const foodPct = Math.max(0, Math.min(1, (obs.food ?? 20) / 20))
  drawRect(rgba, width, height, width - pad - barW - 1, height - pad - barH - 1, barW + 2, barH + 2, 16, 16, 20, 200)
  drawRect(
    rgba,
    width,
    height,
    width - pad - barW,
    height - pad - barH,
    Math.round(barW * foodPct),
    barH,
    224,
    158,
    46,
    235,
  )

  if (mode === 'first_person') {
    const cx = width >> 1
    const cy = height >> 1
    for (let i = -5; i <= 5; i++) {
      setPixel(rgba, width, height, cx + i, cy, 255, 255, 255, 220)
      setPixel(rgba, width, height, cx, cy + i, 255, 255, 255, 220)
    }
  }

  const png = encodePng(width, height, rgba)
  const outPath = opts.outPath ?? join(tmpdir(), `mcagents-${obs.edition}-${obs.username}-${Date.now()}.png`)
  await mkdir(dirname(outPath), { recursive: true })
  await writeFile(outPath, png)

  return {
    path: outPath,
    mime: 'image/png',
    base64: png.toString('base64'),
    width,
    height,
    mode,
    ms: Date.now() - started,
  }
}

function getYawPitchRad(obs: Observation): { yawRad: number; pitchRad: number; forward: Vec3 } {
  // Java mineflayer uses radians (0 = -Z? actually mineflayer yaw=0 is -Z, +yaw is CCW);
  // Bedrock uses degrees (0 = +Z, -90 = +X, 90 = -X). Normalize to unit forward vector!
  if (obs.edition === 'java') {
    const yaw = obs.yaw
    const pitch = obs.pitch
    const cp = Math.cos(pitch)
    return {
      yawRad: yaw,
      pitchRad: pitch,
      forward: { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp },
    }
  }
  const yaw = (obs.yaw * Math.PI) / 180
  const pitch = (obs.pitch * Math.PI) / 180
  const cp = Math.cos(pitch)
  return {
    yawRad: yaw,
    pitchRad: pitch,
    forward: { x: -Math.sin(yaw) * cp, y: -Math.sin(pitch), z: Math.cos(yaw) * cp },
  }
}

function render3D(
  rgba: Uint8Array,
  w: number,
  h: number,
  world: VoxelWorld | null,
  obs: Observation,
  thirdPerson: boolean,
  fovDeg: number,
  maxDist: number,
) {
  const { forward } = getYawPitchRad(obs)
  const fLen = Math.hypot(forward.x, forward.y, forward.z) || 1
  const fx = forward.x / fLen
  const fy = forward.y / fLen
  const fz = forward.z / fLen

  // Right = normalize(forward x up)
  let rx = -fz
  let ry = 0
  let rz = fx
  const rLen = Math.hypot(rx, rz) || 1
  rx /= rLen
  rz /= rLen

  // Up = right x forward
  const ux = ry * fz - rz * fy
  const uy = rz * fx - rx * fz
  const uz = rx * fy - ry * fx

  // Eye origin (Java obs.position is feet; Bedrock obs.position is feet too in our unified Observation)
  let ox = obs.position.x
  let oy = obs.position.y + 1.62
  let oz = obs.position.z
  if (thirdPerson) {
    ox -= fx * 4.5
    oy += 1.4 - fy * 2.5
    oz -= fz * 4.5
  }

  const aspect = w / h
  const tanHalfFov = Math.tan(((fovDeg * Math.PI) / 180) * 0.5)
  const skyTop: RGB = [98, 156, 238]
  const skyHorizon: RGB = [188, 218, 250]
  const depthBuf = new Float32Array(w * h).fill(maxDist + 1)

  for (let py = 0; py < h; py++) {
    const ndcY = 1 - (2 * (py + 0.5)) / h
    const skyT = Math.max(0, Math.min(1, py / (h * 0.65)))
    const skyR = Math.round(skyTop[0] * (1 - skyT) + skyHorizon[0] * skyT)
    const skyG = Math.round(skyTop[1] * (1 - skyT) + skyHorizon[1] * skyT)
    const skyB = Math.round(skyTop[2] * (1 - skyT) + skyHorizon[2] * skyT)

    for (let px = 0; px < w; px++) {
      const ndcX = (2 * (px + 0.5)) / w - 1
      const sx = ndcX * aspect * tanHalfFov
      const sy = ndcY * tanHalfFov

      let dx = fx + rx * sx + ux * sy
      let dy = fy + ry * sx + uy * sy
      let dz = fz + rz * sx + uz * sy
      const dLen = Math.hypot(dx, dy, dz)
      dx /= dLen
      dy /= dLen
      dz /= dLen

      if (!world) {
        setPixel(rgba, w, h, px, py, skyR, skyG, skyB)
        continue
      }

      // Fast 3D DDA traversal
      let bx = Math.floor(ox)
      let by = Math.floor(oy)
      let bz = Math.floor(oz)

      const stepX = dx >= 0 ? 1 : -1
      const stepY = dy >= 0 ? 1 : -1
      const stepZ = dz >= 0 ? 1 : -1
      const tDeltaX = Math.abs(dx) < 1e-7 ? 1e9 : Math.abs(1 / dx)
      const tDeltaY = Math.abs(dy) < 1e-7 ? 1e9 : Math.abs(1 / dy)
      const tDeltaZ = Math.abs(dz) < 1e-7 ? 1e9 : Math.abs(1 / dz)

      let tMaxX = Math.abs(dx) < 1e-7 ? 1e9 : (dx > 0 ? bx + 1 - ox : ox - bx) * tDeltaX
      let tMaxY = Math.abs(dy) < 1e-7 ? 1e9 : (dy > 0 ? by + 1 - oy : oy - by) * tDeltaY
      let tMaxZ = Math.abs(dz) < 1e-7 ? 1e9 : (dz > 0 ? bz + 1 - oz : oz - bz) * tDeltaZ

      let t = 0
      let faceAxis = 1 // 0=X, 1=Y, 2=Z
      let faceSign = 1
      let hitBlock: VoxelBlock | null = null
      let waterTint = 0

      for (let step = 0; step < maxDist * 2.2 && t <= maxDist; step++) {
        const blk = world.getBlock(bx, by, bz)
        if (!isAir(blk)) {
          if (blk!.liquid) {
            waterTint = Math.min(0.55, waterTint + 0.16)
          } else {
            hitBlock = blk
            break
          }
        }
        if (tMaxX < tMaxY && tMaxX < tMaxZ) {
          t = tMaxX
          tMaxX += tDeltaX
          bx += stepX
          faceAxis = 0
          faceSign = -stepX
        } else if (tMaxY < tMaxZ) {
          t = tMaxY
          tMaxY += tDeltaY
          by += stepY
          faceAxis = 1
          faceSign = -stepY
        } else {
          t = tMaxZ
          tMaxZ += tDeltaZ
          bz += stepZ
          faceAxis = 2
          faceSign = -stepZ
        }
      }

      if (!hitBlock) {
        let r = skyR
        let g = skyG
        let b = skyB
        if (waterTint > 0) {
          r = Math.round(r * (1 - waterTint) + 38 * waterTint)
          g = Math.round(g * (1 - waterTint) + 98 * waterTint)
          b = Math.round(b * (1 - waterTint) + 206 * waterTint)
        }
        setPixel(rgba, w, h, px, py, r, g, b)
        continue
      }

      depthBuf[py * w + px] = t
      const base = colorForBlock(hitBlock.name)
      // Directional Minecraft-style face lighting
      let shade = 1.0
      if (faceAxis === 1) shade = faceSign > 0 ? 1.05 : 0.52
      else if (faceAxis === 0) shade = 0.78
      else shade = 0.88

      // Subtle voxel grid edge texture
      const hx = ox + dx * t - bx
      const hy = oy + dy * t - by
      const hz = oz + dz * t - bz
      const u = faceAxis === 0 ? hz : hx
      const v = faceAxis === 1 ? hz : hy
      const edge = u < 0.04 || u > 0.96 || v < 0.04 || v > 0.96 ? 0.92 : 1.0
      const checker = ((Math.floor(u * 4) + Math.floor(v * 4)) & 1) === 0 ? 1.0 : 0.96
      shade *= edge * checker

      // Distance fog toward horizon
      const fog = Math.max(0, Math.min(1, (t - maxDist * 0.55) / (maxDist * 0.45)))
      let r = Math.min(255, Math.round(base[0] * shade))
      let g = Math.min(255, Math.round(base[1] * shade))
      let b = Math.min(255, Math.round(base[2] * shade))

      if (waterTint > 0) {
        r = Math.round(r * (1 - waterTint) + 38 * waterTint)
        g = Math.round(g * (1 - waterTint) + 98 * waterTint)
        b = Math.round(b * (1 - waterTint) + 206 * waterTint)
      }
      r = Math.round(r * (1 - fog) + skyHorizon[0] * fog)
      g = Math.round(g * (1 - fog) + skyHorizon[1] * fog)
      b = Math.round(b * (1 - fog) + skyHorizon[2] * fog)

      setPixel(rgba, w, h, px, py, r, g, b)
    }
  }

  // Project nearby entities & players onto screen (with depth check)
  const markers: Array<{ pos: Vec3; color: RGB; height: number; width: number }> = []
  if (thirdPerson) {
    markers.push({
      pos: { x: obs.position.x, y: obs.position.y + 0.9, z: obs.position.z },
      color: [52, 204, 235],
      height: 1.8,
      width: 0.6,
    })
  }
  for (const p of obs.players) {
    markers.push({
      pos: { x: p.position.x, y: p.position.y + 0.9, z: p.position.z },
      color: [68, 224, 122],
      height: 1.8,
      width: 0.6,
    })
  }
  for (const e of obs.entities) {
    markers.push({
      pos: { x: e.position.x, y: e.position.y + 0.6, z: e.position.z },
      color: e.hostile ? [232, 64, 64] : [242, 212, 64],
      height: 1.1,
      width: 0.6,
    })
  }

  for (const m of markers) {
    const vx = m.pos.x - ox
    const vy = m.pos.y - oy
    const vz = m.pos.z - oz
    const depth = vx * fx + vy * fy + vz * fz
    if (depth <= 0.4 || depth > maxDist) continue
    const camX = vx * rx + vy * ry + vz * rz
    const camY = vx * ux + vy * uy + vz * uz
    const sx = (camX / (depth * tanHalfFov * aspect) + 1) * 0.5 * w
    const sy = (1 - camY / (depth * tanHalfFov)) * 0.5 * h
    const boxH = Math.max(4, Math.min(h * 0.7, (m.height / (depth * tanHalfFov)) * (h * 0.5)))
    const boxW = Math.max(3, Math.min(w * 0.4, (m.width / (depth * tanHalfFov * aspect)) * (w * 0.5)))
    const x0 = Math.floor(sx - boxW / 2)
    const y0 = Math.floor(sy - boxH / 2)
    for (let py = Math.max(0, y0); py < Math.min(h, Math.ceil(y0 + boxH)); py++) {
      for (let px = Math.max(0, x0); px < Math.min(w, Math.ceil(x0 + boxW)); px++) {
        if (depth < depthBuf[py * w + px]!) {
          setPixel(rgba, w, h, px, py, m.color[0], m.color[1], m.color[2], 230)
        }
      }
    }
  }
}

function renderTopDown(rgba: Uint8Array, w: number, h: number, world: VoxelWorld | null, obs: Observation) {
  const radiusBlocks = 32
  const cx = Math.floor(obs.position.x)
  const cy = Math.floor(obs.position.y)
  const cz = Math.floor(obs.position.z)

  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const bx = cx + Math.floor(((px / w) * 2 - 1) * radiusBlocks)
      const bz = cz + Math.floor(((py / h) * 2 - 1) * radiusBlocks)
      if (!world) {
        setPixel(rgba, w, h, px, py, 24, 28, 36)
        continue
      }
      let found: VoxelBlock | null = null
      let hitY = cy
      for (let y = cy + 20; y >= cy - 24; y--) {
        const b = world.getBlock(bx, y, bz)
        if (!isAir(b)) {
          found = b
          hitY = y
          break
        }
      }
      if (!found) {
        setPixel(rgba, w, h, px, py, 22, 26, 34)
        continue
      }
      const c = colorForBlock(found.name)
      const elev = Math.max(0.55, Math.min(1.25, 1 + (hitY - cy) * 0.035))
      setPixel(
        rgba,
        w,
        h,
        px,
        py,
        Math.min(255, Math.round(c[0] * elev)),
        Math.min(255, Math.round(c[1] * elev)),
        Math.min(255, Math.round(c[2] * elev)),
      )
    }
  }

  // Player dot at center + entities
  const toScreen = (p: Vec3) => ({
    x: Math.round(((p.x - cx) / radiusBlocks + 1) * 0.5 * w),
    y: Math.round(((p.z - cz) / radiusBlocks + 1) * 0.5 * h),
  })
  for (const e of obs.entities) {
    const s = toScreen(e.position)
    drawRect(rgba, w, h, s.x - 2, s.y - 2, 4, 4, e.hostile ? 240 : 250, e.hostile ? 55 : 210, 55, 255)
  }
  for (const p of obs.players) {
    const s = toScreen(p.position)
    drawRect(rgba, w, h, s.x - 3, s.y - 3, 6, 6, 60, 230, 120, 255)
  }
  drawRect(rgba, w, h, (w >> 1) - 3, (h >> 1) - 3, 7, 7, 50, 215, 255, 255)
}

function renderIsometric(rgba: Uint8Array, w: number, h: number, world: VoxelWorld | null, obs: Observation) {
  // Clean dark slate background
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 28
    rgba[i + 1] = 36
    rgba[i + 2] = 52
    rgba[i + 3] = 255
  }
  if (!world) return

  const cx = Math.floor(obs.position.x)
  const cy = Math.floor(obs.position.y)
  const cz = Math.floor(obs.position.z)
  const r = 14
  const tileW = Math.max(6, Math.floor(w / (r * 2.4)))
  const tileH = Math.max(3, Math.floor(tileW * 0.5))

  for (let dy = -6; dy <= 10; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        const b = world.getBlock(cx + dx, cy + dy, cz + dz)
        if (isAir(b)) continue
        const sx = Math.floor(w / 2 + (dx - dz) * (tileW * 0.5))
        const sy = Math.floor(h * 0.55 + (dx + dz) * (tileH * 0.5) - dy * tileH)
        const c = colorForBlock(b!.name)
        drawRect(rgba, w, h, sx - tileW / 2, sy - tileH / 2, tileW, tileH, c[0], c[1], c[2], b!.liquid ? 170 : 255)
        drawRect(
          rgba,
          w,
          h,
          sx - tileW / 2,
          sy + tileH / 2,
          tileW / 2,
          tileH,
          Math.round(c[0] * 0.72),
          Math.round(c[1] * 0.72),
          Math.round(c[2] * 0.72),
          255,
        )
        drawRect(
          rgba,
          w,
          h,
          sx,
          sy + tileH / 2,
          tileW / 2,
          tileH,
          Math.round(c[0] * 0.85),
          Math.round(c[1] * 0.85),
          Math.round(c[2] * 0.85),
          255,
        )
      }
    }
  }
  // Highlight player at center
  drawRect(rgba, w, h, Math.floor(w / 2) - 4, Math.floor(h * 0.55) - tileH * 2, 8, tileH * 2, 50, 220, 255, 255)
}

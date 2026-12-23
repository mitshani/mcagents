import type { Vec3 } from '../core/types.js'
import type { BedrockWorld } from './world.js'

/** Bedrock standing eye height offset used in move_player / PlayerAuthInput. */
export const BEDROCK_EYE_HEIGHT = 1.6200103759765625
export const BEDROCK_SNEAK_EYE_HEIGHT = 1.27
const PLAYER_HALF_WIDTH = 0.3
const PLAYER_HEIGHT = 1.8

const GRAVITY = 0.08
const AIR_DRAG_Y = 0.98
const JUMP_VELOCITY = 0.42
const WATER_GRAVITY = 0.02
const WATER_DRAG = 0.8

export interface PhysicsControl {
  forward: number // -1..1 (+1 = forward)
  strafe: number // -1..1 (+1 = left)
  jump: boolean
  sprint: boolean
  sneak: boolean
}

export interface PhysicsState {
  /** Feet position */
  feet: Vec3
  /** Eye position (what BDS expects in PlayerAuthInput.position) */
  eye: Vec3
  velocity: Vec3
  yaw: number // degrees (Bedrock convention: 0=+Z, -90=+X, 90=-X, 180=-Z)
  pitch: number // degrees (-90=up, +90=down)
  onGround: boolean
  inWater: boolean
  onClimbable: boolean
  horizontalCollision: boolean
  verticalCollision: boolean
}

/**
 * Bedrock survival physics engine running at 20 Hz (50ms/tick).
 * Mirrors Bedrock's client-side movement simulation closely enough to pass
 * `server-authoritative-movement=server-auth` + `correct-player-movement=true`.
 */
export class BedrockPhysics {
  readonly state: PhysicsState = {
    feet: { x: 0.5, y: 65, z: 0.5 },
    eye: { x: 0.5, y: 65 + BEDROCK_EYE_HEIGHT, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    onGround: true,
    inWater: false,
    onClimbable: false,
    horizontalCollision: false,
    verticalCollision: false,
  }

  private lastControl: PhysicsControl = { forward: 0, strafe: 0, jump: false, sprint: false, sneak: false }
  private sprinting = false
  private sneaking = false

  constructor(private readonly world: BedrockWorld) {}

  /** Sync state from an authoritative server eye position (`respawn`, `move_player`, `correct_player_move_prediction`). */
  setFromEyePosition(eyePos: Vec3, velocity?: Vec3, onGround?: boolean): void {
    const eyeH = this.sneaking ? BEDROCK_SNEAK_EYE_HEIGHT : BEDROCK_EYE_HEIGHT
    this.state.eye = { x: eyePos.x, y: eyePos.y, z: eyePos.z }
    this.state.feet = { x: eyePos.x, y: eyePos.y - eyeH, z: eyePos.z }
    if (velocity) this.state.velocity = { x: velocity.x, y: velocity.y, z: velocity.z }
    if (onGround !== undefined) this.state.onGround = onGround
  }

  /** Step one 50ms physics tick and return the `PlayerAuthInput` delta + input flags. */
  step(control: PhysicsControl): { delta: Vec3; flags: string[]; moveVector: { x: number; z: number } } {
    const prevFlags: string[] = []
    const { feet, velocity } = this.state

    // Update water & climbable sensors
    const bx = Math.floor(feet.x)
    const by = Math.floor(feet.y)
    const bz = Math.floor(feet.z)
    const inWater = this.world.isLiquid(bx, by, bz) || this.world.isLiquid(bx, by + 1, bz)
    const feetBlock = this.world.getBlock(bx, by, bz)
    const onClimbable = Boolean(feetBlock?.climbable)
    this.state.inWater = inWater
    this.state.onClimbable = onClimbable

    // Sprint / sneak state transitions
    const wantSprint = control.sprint && control.forward > 0 && !control.sneak
    if (wantSprint && !this.sprinting) {
      this.sprinting = true
      prevFlags.push('start_sprinting')
    } else if (!wantSprint && this.sprinting) {
      this.sprinting = false
      prevFlags.push('stop_sprinting')
    }
    if (control.sneak && !this.sneaking) {
      this.sneaking = true
      prevFlags.push('start_sneaking')
    } else if (!control.sneak && this.sneaking) {
      this.sneaking = false
      prevFlags.push('stop_sneaking')
    }

    // Movement direction from yaw (Bedrock: 0=+Z, -90=+X, 90=-X, 180=-Z)
    const yawRad = (this.state.yaw * Math.PI) / 180
    const sinY = Math.sin(yawRad)
    const cosY = Math.cos(yawRad)

    let fwd = control.forward
    let strafe = control.strafe
    const mag = Math.hypot(fwd, strafe)
    if (mag > 1) {
      fwd /= mag
      strafe /= mag
    }

    // Horizontal acceleration
    const baseSpeed = this.sprinting ? 0.13 : this.sneaking ? 0.03 : 0.1
    const slipperiness = this.state.onGround ? 0.6 : 1.0
    const accel = inWater
      ? 0.02
      : this.state.onGround
        ? baseSpeed * (0.16277136 / (slipperiness * slipperiness * slipperiness))
        : this.sprinting
          ? 0.026
          : 0.02

    const worldDx = (-sinY * fwd + cosY * strafe) * accel
    const worldDz = (cosY * fwd + sinY * strafe) * accel

    velocity.x += worldDx
    velocity.z += worldDz

    // Jump / swim up / ladder climb
    let startedJump = false
    if (control.jump) {
      if (inWater) {
        velocity.y += 0.04
        if (velocity.y > 0.3) velocity.y = 0.3
      } else if (onClimbable) {
        velocity.y = 0.2
      } else if (this.state.onGround) {
        velocity.y = JUMP_VELOCITY
        if (this.sprinting) {
          velocity.x += -sinY * 0.2
          velocity.z += cosY * 0.2
        }
        this.state.onGround = false
        startedJump = true
      }
    }

    // Only apply gravity when the chunk beneath us is loaded
    const chunkLoaded = this.world.isLoaded(feet.x, feet.z)
    const prevFeet = { ...feet }

    if (chunkLoaded) {
      // Axis-separated AABB swept collision: Y, then X, then Z
      const movedY = this.moveAxis('y', velocity.y)
      const collidedY = Math.abs(movedY - velocity.y) > 1e-6
      this.state.onGround = collidedY && velocity.y < 0
      this.state.verticalCollision = collidedY
      if (collidedY) velocity.y = 0

      // Sneak edge protection: do not step off solid block while sneaking on ground
      let reqX = velocity.x
      let reqZ = velocity.z
      if (this.sneaking && this.state.onGround) {
        if (!this.hasSolidBelow(feet.x + reqX, feet.y, feet.z)) reqX = 0
        if (!this.hasSolidBelow(feet.x + reqX, feet.y, feet.z + reqZ)) reqZ = 0
      }

      const movedX = this.moveAxis('x', reqX)
      const movedZ = this.moveAxis('z', reqZ)
      const collidedX = Math.abs(movedX - reqX) > 1e-6
      const collidedZ = Math.abs(movedZ - reqZ) > 1e-6
      this.state.horizontalCollision = collidedX || collidedZ
      if (collidedX) velocity.x = 0
      if (collidedZ) velocity.z = 0

      // Gravity & drag for next tick
      if (inWater) {
        velocity.y = (velocity.y - WATER_GRAVITY) * WATER_DRAG
        velocity.x *= WATER_DRAG
        velocity.z *= WATER_DRAG
      } else if (onClimbable) {
        velocity.y = Math.max(-0.15, Math.min(0.2, velocity.y))
        velocity.x *= 0.6
        velocity.z *= 0.6
      } else {
        velocity.y = (velocity.y - GRAVITY) * AIR_DRAG_Y
        const drag = this.state.onGround ? slipperiness * 0.91 : 0.91
        velocity.x *= drag
        velocity.z *= drag
      }
    } else {
      velocity.x = 0
      velocity.y = 0
      velocity.z = 0
    }

    if (Math.abs(velocity.x) < 1e-4) velocity.x = 0
    if (Math.abs(velocity.z) < 1e-4) velocity.z = 0

    const eyeH = this.sneaking ? BEDROCK_SNEAK_EYE_HEIGHT : BEDROCK_EYE_HEIGHT
    this.state.eye = { x: feet.x, y: feet.y + eyeH, z: feet.z }

    const delta: Vec3 = {
      x: feet.x - prevFeet.x,
      y: this.state.onGround ? -0.0784000015258789 : feet.y - prevFeet.y,
      z: feet.z - prevFeet.z,
    }

    // Build Bedrock 1.26 InputData flags
    const flags = [...prevFlags]
    if (fwd > 0.1) flags.push('up')
    if (fwd < -0.1) flags.push('down')
    if (strafe > 0.1) flags.push('left')
    if (strafe < -0.1) flags.push('right')
    if (control.jump) {
      flags.push('jumping', 'jump_current_raw')
      if (!this.lastControl.jump) flags.push('jump_down', 'jump_pressed_raw')
      if (startedJump) flags.push('start_jumping')
    } else if (this.lastControl.jump) {
      flags.push('jump_released_raw')
    }
    if (this.sprinting) flags.push('sprinting', 'sprint_down')
    if (this.sneaking) {
      flags.push('sneaking', 'sneak_current_raw')
      if (!this.lastControl.sneak) flags.push('sneak_down', 'sneak_pressed_raw')
    } else if (this.lastControl.sneak) {
      flags.push('sneak_released_raw')
    }
    if (this.state.horizontalCollision) flags.push('horizontal_collision')
    if (this.state.verticalCollision) flags.push('vertical_collision')

    this.lastControl = { ...control }
    return { delta, flags, moveVector: { x: strafe, z: fwd } }
  }

  private hasSolidBelow(x: number, feetY: number, z: number): boolean {
    const minX = Math.floor(x - PLAYER_HALF_WIDTH)
    const maxX = Math.floor(x + PLAYER_HALF_WIDTH)
    const minZ = Math.floor(z - PLAYER_HALF_WIDTH)
    const maxZ = Math.floor(z + PLAYER_HALF_WIDTH)
    const by = Math.floor(feetY - 0.05)
    for (let bx = minX; bx <= maxX; bx++) {
      for (let bz = minZ; bz <= maxZ; bz++) {
        if (this.world.isSolid(bx, by, bz)) return true
      }
    }
    return false
  }

  private collidesAt(x: number, feetY: number, z: number): boolean {
    const eps = 1e-4
    const minX = Math.floor(x - PLAYER_HALF_WIDTH + eps)
    const maxX = Math.floor(x + PLAYER_HALF_WIDTH - eps)
    const minY = Math.floor(feetY + eps)
    const maxY = Math.floor(feetY + PLAYER_HEIGHT - eps)
    const minZ = Math.floor(z - PLAYER_HALF_WIDTH + eps)
    const maxZ = Math.floor(z + PLAYER_HALF_WIDTH - eps)

    for (let bx = minX; bx <= maxX; bx++) {
      for (let by = minY; by <= maxY; by++) {
        for (let bz = minZ; bz <= maxZ; bz++) {
          if (this.world.isSolid(bx, by, bz)) return true
        }
      }
    }
    return false
  }

  private moveAxis(axis: 'x' | 'y' | 'z', amount: number): number {
    if (Math.abs(amount) < 1e-7) return 0
    const { feet } = this.state
    const steps = Math.max(1, Math.ceil(Math.abs(amount) / 0.1))
    const step = amount / steps
    let moved = 0

    for (let i = 0; i < steps; i++) {
      const nx = axis === 'x' ? feet.x + step : feet.x
      const ny = axis === 'y' ? feet.y + step : feet.y
      const nz = axis === 'z' ? feet.z + step : feet.z
      if (this.collidesAt(nx, ny, nz)) {
        // Snap cleanly to block boundary on Y collision
        if (axis === 'y' && step < 0) {
          feet.y = Math.floor(ny) + 1
        }
        break
      }
      feet.x = nx
      feet.y = ny
      feet.z = nz
      moved += step
    }
    return moved
  }
}

/**
 * Edition-agnostic model shared by Java, Bedrock, and Education adapters.
 * Every player action runs 100% client-side over the game protocol.
 */

export type Edition = 'java' | 'bedrock' | 'education'

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface BlockPos extends Vec3 {}

export interface InventorySlot {
  /** 0-8 hotbar, 9-35 inventory, 36-39 armor, -1 offhand where applicable */
  slot: number
  name: string
  displayName?: string
  count: number
  /** item id for the edition (numeric for bedrock/education, numeric/namespaced for java) */
  itemId?: string | number
  /** Bedrock server-authoritative stack network id */
  stackId?: number
  metadata?: number
  durability?: number
  maxDurability?: number
  nbt?: Record<string, unknown>
}

export interface NearbyPlayer {
  username: string
  uuid?: string
  entityId?: string | number
  position: Vec3
  distance: number
  gamemode?: string
  health?: number
}

export interface NearbyEntity {
  id: string | number
  name: string
  type: string
  position: Vec3
  velocity?: Vec3
  distance: number
  health?: number
  hostile?: boolean
}

export interface NearbyBlock {
  position: Vec3
  name: string
  distance: number
  hardness?: number
}

export interface VoxelBlock {
  name: string
  stateId: number
  solid: boolean
  transparent: boolean
  liquid: boolean
  climbable: boolean
  diggable: boolean
  hardness: number
  material: string
  boundingBox: 'block' | 'empty'
}

export interface VoxelWorld {
  getBlock(x: number, y: number, z: number): VoxelBlock | null
  isLoaded(x: number, z: number): boolean
  getLoadedChunkCount(): number
  raycast?(
    origin: Vec3,
    direction: Vec3,
    maxDistance: number,
  ): { position: BlockPos; face: Vec3; block: VoxelBlock; hit: Vec3 } | null
}

export interface Observation {
  edition: Edition
  botId?: string
  username: string
  connected: boolean
  dimension: string
  gamemode?: string
  position: Vec3
  yaw: number
  pitch: number
  velocity?: Vec3
  onGround?: boolean
  health?: number
  food?: number
  saturation?: number
  experience?: { level: number; points: number }
  time?: { timeOfDay: number; day: number }
  weather?: 'clear' | 'rain' | 'thunder'
  loadedChunks?: number
  inventory: InventorySlot[]
  heldItem?: InventorySlot | null
  armor?: InventorySlot[]
  offhand?: InventorySlot | null
  players: NearbyPlayer[]
  entities: NearbyEntity[]
  effects?: Array<{ name: string; amplifier: number; duration: number }>
  eduFeatures?: {
    enabled: boolean
    worldBuilder?: boolean
    activeNpcDialogue?: { npcName: string; dialogue: string; screenName: string } | null
    agentPosition?: Vec3 | null
  }
}

export interface MoveOptions {
  /** allow breaking blocks that are in the way */
  dig?: boolean
  /** allow placing blocks to bridge/pillar */
  place?: boolean
  /** sprint when possible */
  sprint?: boolean
  /** max time to spend, ms */
  timeoutMs?: number
  /** stop within this distance of the target */
  range?: number
}

export interface ActionResult<T = unknown> {
  ok: boolean
  action: string
  edition: Edition
  detail?: T
  error?: string
  /** wall clock ms the action took */
  ms?: number
}

export interface ContainerState {
  windowId: number
  type: string
  position: BlockPos
  slots: InventorySlot[]
}

export interface ScreenshotOptions {
  mode?: 'first_person' | 'third_person' | 'top_down' | 'isometric'
  width?: number
  height?: number
  fov?: number
  maxDistance?: number
  outPath?: string
}

export interface ScreenshotResult {
  path: string
  mime: 'image/png'
  base64: string
  width: number
  height: number
  mode: string
  ms: number
}

export interface ConnectOptions {
  host: string
  port: number
  username: string
  /** offline / cracked auth (default true for local servers) */
  offline?: boolean
  /** protocol version override, edition specific */
  version?: string
  timeoutMs?: number
  /** Bedrock / Education transport */
  networkId?: string
  signalling?: 'lan' | 'services'
  transport?: 'nethernet' | 'raknet'
  /** Education Edition connection mode */
  educationMode?: 'direct' | 'join_code' | 'websocket'
  /** Education 4-picture join code (comma/space separated icons or 4-char shorthand) */
  joinCode?: string
  /** Education Entra ID tenant / client / cache options */
  tenantId?: string
  clientId?: string
  tokenCachePath?: string
  /** Education /connect WebSocket bridge listen host/port */
  wsHost?: string
  wsPort?: number
}

/**
 * The contract every edition implements.
 * All gameplay methods must operate 100% client-side with zero RCON/console cheats.
 */
export interface PlayerDriver {
  readonly edition: Edition
  readonly username: string

  connect(opts: ConnectOptions): Promise<void>
  disconnect(): Promise<void>
  isConnected(): boolean

  observe(): Promise<Observation>
  getWorld?(): VoxelWorld | null

  moveTo(target: Vec3, opts?: MoveOptions): Promise<ActionResult>
  look(yaw: number, pitch: number): Promise<ActionResult>
  lookAt(target: Vec3): Promise<ActionResult>
  jump(): Promise<ActionResult>
  sneak(on: boolean): Promise<ActionResult>

  dig(position: BlockPos): Promise<ActionResult>
  place(blockName: string, position: BlockPos, face?: Vec3): Promise<ActionResult>
  use(hand?: 'main' | 'off'): Promise<ActionResult>
  useOn(position: BlockPos, face?: Vec3): Promise<ActionResult>
  attack(entityId: string | number): Promise<ActionResult>
  equip(itemName: string, destination?: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet'): Promise<ActionResult>
  drop(itemName: string, count?: number): Promise<ActionResult>
  craft(itemName: string, count: number): Promise<ActionResult>
  smelt?(position: BlockPos, input: string, fuel: string, count: number): Promise<ActionResult>
  eat(foodName?: string): Promise<ActionResult>
  sleep(position?: BlockPos): Promise<ActionResult>
  respawn(): Promise<ActionResult>

  /** Container operations (chests, barrels, furnaces) 100% client-side */
  openContainer?(position: BlockPos): Promise<ActionResult<ContainerState>>
  closeContainer?(): Promise<ActionResult>
  containerTransfer?(opts: {
    position: BlockPos
    direction: 'deposit' | 'withdraw'
    item: string
    count?: number
  }): Promise<ActionResult>

  chat(message: string): Promise<ActionResult>

  /** Blocks within radius, sorted by distance */
  scan(radius: number, filter?: string[]): Promise<NearbyBlock[]>
  /** Headless 100% client-side screenshot rendered from the decoded voxel world */
  screenshot(opts?: ScreenshotOptions): Promise<ScreenshotResult>

  onChat?(fn: (m: { username: string; message: string }) => void): void
}

export class UnsupportedAction extends Error {
  constructor(edition: Edition, action: string, hint?: string) {
    super(`${action} is not implemented for ${edition}${hint ? ` (${hint})` : ''}`)
    this.name = 'UnsupportedAction'
  }
}

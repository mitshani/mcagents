import { BedrockPlayer } from './bedrock.js'
import { EducationAuth, type EduAuthSession } from '../education/auth.js'
import { resolveEducationJoinCode, type ResolvedEduSession } from '../education/signaling.js'
import {
  DEFAULT_EDUCATION_VERSION,
  parseEducationSettingsPacket,
  parseNpcDialoguePacket,
  resolveEducationVersion,
  type EduNpcDialogue,
  type EduSettingsState,
} from '../education/versions.js'
import { EducationWsBridge } from '../education/ws-bridge.js'
import type {
  ActionResult,
  BlockPos,
  ConnectOptions,
  ContainerState,
  MoveOptions,
  NearbyBlock,
  Observation,
  PlayerDriver,
  ScreenshotOptions,
  ScreenshotResult,
  Vec3,
  VoxelWorld,
} from '../core/types.js'

/**
 * Minecraft Education Edition PlayerDriver (`edition: 'education'`).
 *
 * Shares 100% of the upgraded Bedrock voxel/physics/pathfinding/digging/placing/
 * inventory/crafting/combat/100x-speed/screenshot engine and layers the 4 Education capabilities:
 * 1. `EducationAuth` (Microsoft Entra ID M365 OAuth 2.0 Device Code + cached refresh tokens + offline)
 * 2. Independent Education protocol version table & Edu packet support (`education_settings`,
 *    `npc_dialogue`, `npc_request`, `edu_uri_resource_packet`, Chemistry blocks/items, world-builder)
 * 3. 3-tier connection modes:
 *    - `direct`: Direct IP / LAN / `bedrock_server_edu` over NetherNet or RakNet
 *    - `join_code`: 4-picture Join Code -> NetherNet WebRTC session resolver
 *    - `websocket`: Official `/connect` (`/wsserver`) WebSocket bridge driving the in-game Agent mob
 */
export class EducationPlayer extends BedrockPlayer implements PlayerDriver {
  private mode: 'direct' | 'join_code' | 'websocket' = 'direct'
  private wsBridge: EducationWsBridge | null = null
  private authSession: EduAuthSession | null = null
  private resolvedJoinSession: ResolvedEduSession | null = null
  private eduSettings: EduSettingsState = {}
  private lastNpcDialogue: EduNpcDialogue | null = null

  constructor(log: (msg: string) => void = () => {}) {
    super(log, 'education', DEFAULT_EDUCATION_VERSION)
  }

  get activeMode(): 'direct' | 'join_code' | 'websocket' {
    return this.mode
  }

  get eduState(): {
    mode: 'direct' | 'join_code' | 'websocket'
    auth: Pick<EduAuthSession, 'mode' | 'serviceTokenVerified'> | null
    joinSession: ResolvedEduSession | null
    settings: EduSettingsState
    npcDialogue: EduNpcDialogue | null
  } {
    return {
      mode: this.mode,
      auth: this.authSession && {
        mode: this.authSession.mode,
        serviceTokenVerified: this.authSession.serviceTokenVerified,
      },
      joinSession: this.resolvedJoinSession,
      settings: this.eduSettings,
      npcDialogue: this.lastNpcDialogue,
    }
  }

  override isConnected(): boolean {
    if (this.mode === 'websocket') return Boolean(this.wsBridge?.isConnected())
    return super.isConnected()
  }

  override getWorld(): VoxelWorld {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.getWorld()
    return super.getWorld()
  }

  override async connect(opts: ConnectOptions): Promise<void> {
    this.mode = opts.educationMode ?? (opts.joinCode ? 'join_code' : opts.wsPort ? 'websocket' : 'direct')

    // Tier 3: Official /connect (/wsserver) WebSocket bridge
    if (this.mode === 'websocket') {
      this.wsBridge = new EducationWsBridge(this.log)
      await this.wsBridge.connect(opts)
      this.username = this.wsBridge.username
      return
    }

    // Layer 1: EducationAuth (Entra ID M365 Device Code + refresh cache, or offline)
    const auth = new EducationAuth({
      tenantId: opts.tenantId,
      clientId: opts.clientId,
      cachePath: opts.tokenCachePath,
      offline: opts.offline !== false,
      onDeviceCode: (p) => this.log(`[education:auth] ${p.message}`),
    })
    this.authSession = await auth.authenticate(opts.username)

    // Layer 2: Independent Education version pinning
    const verEntry = resolveEducationVersion(opts.version)
    let host = opts.host
    let port = opts.port
    let transport = opts.transport ?? verEntry.defaultTransport

    // Tier 2: 4-picture Join Code -> NetherNet session resolution
    if (this.mode === 'join_code') {
      if (!opts.joinCode) throw new Error('educationMode "join_code" requires joinCode (4 icons)')
      const resolved = await resolveEducationJoinCode(opts.joinCode, {
        accessToken: this.authSession.eduServiceToken,
      })
      this.resolvedJoinSession = resolved
      host = resolved.host
      port = resolved.port
      transport = resolved.transport
    }

    await super.connect({
      ...opts,
      host,
      port,
      transport,
      version: verEntry.bedrockProtocolVersion,
      networkId: this.resolvedJoinSession?.nethernetNetworkId,
      signalling: this.resolvedJoinSession?.nethernetNetworkId ? 'services' : 'lan',
      username: this.authSession.username || opts.username,
    })
  }

  protected override bindPacketHandlers(client: any): void {
    super.bindPacketHandlers(client)

    client.on('education_settings', (p: any) => {
      this.eduSettings = { ...this.eduSettings, ...parseEducationSettingsPacket(p) }
      this.eduFeaturesEnabled = true
    })

    client.on('edu_uri_resource_packet', (p: any) => {
      const resource = p?.resource ?? p
      this.eduSettings.lastUriResource = {
        buttonName: String(resource?.button_name ?? ''),
        linkUri: String(resource?.link_uri ?? ''),
      }
    })

    client.on('npc_dialogue', (p: any) => {
      this.lastNpcDialogue = parseNpcDialoguePacket(p)
      this.activeNpcDialogue = this.lastNpcDialogue
    })
  }

  /** Execute an Education NPC dialogue action button via `npc_request` packet. */
  async interactNpc(entityRuntimeId: string | number, actionIndex = 0, sceneName = ''): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) {
      return {
        ok: false,
        action: 'interactNpc',
        edition: this.edition,
        error: 'Agent bridge cannot select NPC dialogue actions',
      }
    }
    return this.result('interactNpc', async () => {
      const client = this.requireClient()
      client.queue('npc_request', {
        runtime_entity_id: BigInt(entityRuntimeId),
        request_type: 'execute_action',
        command: String(actionIndex),
        action_type: 'execute_action',
        scene_name: sceneName,
      })
      return { entityRuntimeId, actionIndex, sceneName }
    })
  }

  // Delegate PlayerDriver calls seamlessly to wsBridge when in websocket mode
  override async disconnect(): Promise<void> {
    if (this.mode === 'websocket' && this.wsBridge) {
      await this.wsBridge.disconnect()
      this.wsBridge = null
      return
    }
    return super.disconnect()
  }

  override async observe(): Promise<Observation> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.observe()
    return super.observe()
  }

  override moveTo(target: Vec3, opts?: MoveOptions): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.moveTo(target, opts)
    return super.moveTo(target, opts)
  }

  override look(yaw: number, pitch: number): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.look(yaw, pitch)
    return super.look(yaw, pitch)
  }

  override lookAt(target: Vec3): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.lookAt(target)
    return super.lookAt(target)
  }

  override jump(): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.jump()
    return super.jump()
  }

  override sneak(on: boolean): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.sneak(on)
    return super.sneak(on)
  }

  override dig(position: BlockPos): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.dig(position)
    return super.dig(position)
  }

  override place(blockName: string, position: BlockPos, face?: Vec3): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.place(blockName, position)
    return super.place(blockName, position, face)
  }

  override use(hand?: 'main' | 'off'): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.use()
    return super.use(hand)
  }

  override useOn(position: BlockPos, face?: Vec3): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.useOn(position)
    return super.useOn(position, face)
  }

  override attack(entityId: string | number): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.attack(entityId)
    return super.attack(entityId)
  }

  override equip(
    itemName: string,
    dest?: 'hand' | 'offhand' | 'head' | 'torso' | 'legs' | 'feet',
  ): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.equip(itemName)
    return super.equip(itemName, dest)
  }

  override drop(itemName: string, count?: number): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.drop(itemName, count)
    return super.drop(itemName, count)
  }

  override craft(itemName: string, count = 1): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.craft(itemName, count)
    return super.craft(itemName, count)
  }

  override eat(foodName?: string): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.eat()
    return super.eat(foodName)
  }

  override sleep(position?: BlockPos): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.sleep()
    return super.sleep(position)
  }

  override respawn(): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.respawn()
    return super.respawn()
  }

  override openContainer(position: BlockPos): Promise<ActionResult<ContainerState>> {
    return super.openContainer(position)
  }

  override chat(message: string): Promise<ActionResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.chat(message)
    return super.chat(message)
  }

  override scan(radius: number, filter?: string[]): Promise<NearbyBlock[]> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.scan(radius, filter)
    return super.scan(radius, filter)
  }

  override screenshot(opts?: ScreenshotOptions): Promise<ScreenshotResult> {
    if (this.mode === 'websocket' && this.wsBridge) return this.wsBridge.screenshot(opts)
    return super.screenshot(opts)
  }

  override onChat(fn: (m: { username: string; message: string }) => void): void {
    if (this.mode === 'websocket' && this.wsBridge) {
      this.wsBridge.onChat(fn)
      return
    }
    super.onChat(fn)
  }
}

/**
 * Independent Minecraft Education Edition protocol version table & Edu feature metadata.
 *
 * Education Edition lags mainline Bedrock releases (e.g., Edu 1.21.9x while mainline BDS
 * is on 1.26.x). Keeping an explicit version map prevents mainline updates from breaking
 * Education servers or clients, while allowing instant override via `MC_EDUCATION_VERSION`
 * or `ConnectOptions.version`.
 */

export interface EduVersionEntry {
  eduRelease: string
  /** Underlying bedrock-protocol / minecraft-data version string */
  bedrockProtocolVersion: string
  protocolNumber: number
  defaultTransport: 'nethernet' | 'raknet'
  notes: string
}

export const EDUCATION_VERSION_TABLE: Record<string, EduVersionEntry> = {
  '1.21.93': {
    eduRelease: '1.21.93',
    bedrockProtocolVersion: '1.21.93',
    protocolNumber: 819,
    defaultTransport: 'nethernet',
    notes: 'Minecraft Education 2025/2026 release track (NetherNet WebRTC + RakNet LAN)',
  },
  '1.21.80': {
    eduRelease: '1.21.80',
    bedrockProtocolVersion: '1.21.80',
    protocolNumber: 800,
    defaultTransport: 'nethernet',
    notes: 'Minecraft Education 1.21.80 classroom release',
  },
  '1.21.60': {
    eduRelease: '1.21.60',
    bedrockProtocolVersion: '1.21.60',
    protocolNumber: 776,
    defaultTransport: 'raknet',
    notes: 'Minecraft Education 1.21.60 (legacy RakNet/LAN compatible)',
  },
  '1.26.60': {
    eduRelease: '1.26.60',
    bedrockProtocolVersion: '1.26.60',
    protocolNumber: 2225,
    defaultTransport: 'nethernet',
    notes: 'Modern BDS 1.26 server running with edu_features_enabled',
  },
}

export const DEFAULT_EDUCATION_VERSION = '1.21.93'

export function resolveEducationVersion(requested?: string): EduVersionEntry {
  const key = (requested ?? process.env.MC_EDUCATION_VERSION ?? DEFAULT_EDUCATION_VERSION).trim()
  const exact = EDUCATION_VERSION_TABLE[key]
  if (exact) return exact
  // Allow arbitrary pinned bedrock-protocol version strings (e.g. future Edu releases)
  return {
    eduRelease: key,
    bedrockProtocolVersion: key,
    protocolNumber: 0,
    defaultTransport: 'nethernet',
    notes: 'Custom pinned Education protocol version',
  }
}

/** Education-specific Chemistry workstations, special blocks, and classroom items. */
export const EDU_CHEMISTRY_BLOCKS = new Set([
  'compound_creator',
  'element_constructor',
  'material_reducer',
  'lab_table',
  'chemistry_table',
  'underwater_torch',
  'colored_torch_rg',
  'colored_torch_bp',
  'hard_glass',
  'hard_glass_pane',
  'hard_stained_glass',
  'hard_stained_glass_pane',
  'chemical_heat',
  'border_block',
  'allow',
  'deny',
  'chalkboard',
  'camera',
  'portfolio',
])

export const EDU_CHEMISTRY_ITEMS = new Set([
  'balloon',
  'bleach',
  'compound',
  'glow_stick',
  'ice_bomb',
  'medicine',
  'rapid_fertilizer',
  'sparkler',
  'super_fertilizer',
  'camera',
  'portfolio',
  'chalkboard',
  'npc_spawn_egg',
  'agent_spawn_egg',
])

export function isEduBlockOrItem(name: string): boolean {
  const short = name.replace(/^minecraft:/, '').toLowerCase()
  return (
    EDU_CHEMISTRY_BLOCKS.has(short) ||
    EDU_CHEMISTRY_ITEMS.has(short) ||
    short.startsWith('element_') ||
    short.startsWith('hard_')
  )
}

export interface EduSettingsState {
  codeBuilderDefaultUri?: string
  codeBuilderTitle?: string
  canResizeCodeBuilder?: boolean
  hasAgentCapabilities?: boolean
  agentCanModifyBlocks?: boolean
  hasQuiz?: boolean
  overrideUri?: string
  lastUriResource?: { buttonName: string; linkUri: string }
}

export interface EduNpcDialogue {
  entityId: string
  npcName: string
  dialogue: string
  screenName: string
  actions: Array<{ button_name?: string; text?: string; mode?: number }>
}

/** Parse an `npc_dialogue` packet safely into a typed structure. */
export function parseNpcDialoguePacket(packet: any): EduNpcDialogue | null {
  if (!packet || packet.action_type === 'close' || packet.action_type === 1) return null
  let actions: Array<{ button_name?: string; text?: string; mode?: number }> = []
  if (typeof packet.action_json === 'string' && packet.action_json.trim()) {
    try {
      const parsed = JSON.parse(packet.action_json)
      if (Array.isArray(parsed)) actions = parsed
    } catch {}
  }
  return {
    entityId: String(packet.entity_id ?? ''),
    npcName: String(packet.npc_name ?? 'NPC'),
    dialogue: String(packet.dialogue ?? ''),
    screenName: String(packet.screen_name ?? ''),
    actions,
  }
}

/** Parse an `education_settings` packet into clean metadata. */
export function parseEducationSettingsPacket(packet: any): EduSettingsState {
  return {
    codeBuilderDefaultUri: packet?.CodeBuilderDefaultURI ?? undefined,
    codeBuilderTitle: packet?.CodeBuilderTitle ?? undefined,
    canResizeCodeBuilder: Boolean(packet?.CanResizeCodeBuilder),
    hasAgentCapabilities: Boolean(packet?.has_agent_capabilities),
    agentCanModifyBlocks: packet?.agent_capabilities?.can_modify_blocks ?? undefined,
    hasQuiz: Boolean(packet?.HasQuiz),
    overrideUri: packet?.HasOverrideURI ? packet?.OverrideURI : undefined,
  }
}

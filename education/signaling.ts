/**
 * Minecraft Education Edition 4-Picture Join Code codec & NetherNet WebRTC session resolver.
 *
 * Minecraft Education hosts share multiplayer worlds using a 4-icon code drawn from an
 * 18-picture alphabet (18^4 = 104,976 possible codes). This module:
 * 1. Parses, validates, normalizes, encodes, and decodes 4-picture join codes (by icon name,
 *    aliases, or compact numeric index).
 * 2. Resolves a join code into a NetherNet WebRTC session descriptor (`networkId`,
 *    `signallingUrl`, `iceServers`, `hostName`, `worldName`) via the Education discovery
 *    service (requiring a live Entra ID / Edu service bearer token for cloud-hosted worlds),
 *    or local LAN override for testing.
 *
 * Cloud discovery requires a verified MC_EDU_DISCOVERY_ENDPOINT.
 */

export const EDU_JOIN_CODE_ICONS = [
  'book_quill',
  'balloon',
  'rail',
  'alex',
  'cookie',
  'fish',
  'agent',
  'cake',
  'pickaxe',
  'water_bucket',
  'steve',
  'apple',
  'carrot',
  'panda',
  'sign',
  'potion',
  'map',
  'llama',
] as const

export type EduJoinIcon = (typeof EDU_JOIN_CODE_ICONS)[number]

const ICON_ALIASES: Record<string, EduJoinIcon> = {
  book: 'book_quill',
  bookandquill: 'book_quill',
  book_and_quill: 'book_quill',
  quill: 'book_quill',
  balloon: 'balloon',
  rail: 'rail',
  rails: 'rail',
  minecart_rail: 'rail',
  alex: 'alex',
  cookie: 'cookie',
  fish: 'fish',
  cod: 'fish',
  agent: 'agent',
  cake: 'cake',
  pickaxe: 'pickaxe',
  pick: 'pickaxe',
  water: 'water_bucket',
  bucket: 'water_bucket',
  waterbucket: 'water_bucket',
  water_bucket: 'water_bucket',
  steve: 'steve',
  apple: 'apple',
  carrot: 'carrot',
  panda: 'panda',
  sign: 'sign',
  potion: 'potion',
  bottle: 'potion',
  map: 'map',
  llama: 'llama',
}

export interface ParsedJoinCode {
  icons: [EduJoinIcon, EduJoinIcon, EduJoinIcon, EduJoinIcon]
  indices: [number, number, number, number]
  /** Canonical hyphen-joined string, e.g. "panda-cake-apple-agent" */
  canonical: string
  /** Base-18 numeric identifier in [0, 104975] */
  numericId: number
}

export interface ResolvedEduSession {
  joinCode: ParsedJoinCode
  transport: 'nethernet' | 'raknet'
  host: string
  port: number
  nethernetNetworkId?: string
  signallingUrl?: string
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>
  hostName?: string
  worldName?: string
  protocolVersion?: string
  /** Flags whether resolution came from a live org-authenticated discovery response or local mapping */
  source: 'edu_discovery' | 'local_override'
}

export function normalizeJoinIcon(token: string): EduJoinIcon {
  const key = token
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  if ((EDU_JOIN_CODE_ICONS as readonly string[]).includes(key)) {
    return key as EduJoinIcon
  }
  const alias = ICON_ALIASES[key] ?? ICON_ALIASES[key.replace(/_/g, '')]
  if (alias) return alias
  throw new Error(`unknown Education join-code icon "${token}". Valid icons: ${EDU_JOIN_CODE_ICONS.join(', ')}`)
}

/** Parse a 4-picture join code string (e.g. "panda, cake, apple, agent" or "panda-cake-apple-agent"). */
export function parseJoinCode(input: string | EduJoinIcon[]): ParsedJoinCode {
  const tokens = Array.isArray(input)
    ? input
    : input
        .trim()
        .split(/[\s,|/-]+/)
        .filter(Boolean)

  if (tokens.length !== 4) {
    throw new Error(`Education join code must contain exactly 4 icons, got ${tokens.length} ("${input}")`)
  }

  const icons = tokens.map(normalizeJoinIcon) as [EduJoinIcon, EduJoinIcon, EduJoinIcon, EduJoinIcon]
  const indices = icons.map((ic) => EDU_JOIN_CODE_ICONS.indexOf(ic)) as [number, number, number, number]
  const base = EDU_JOIN_CODE_ICONS.length
  const numericId = ((indices[0] * base + indices[1]) * base + indices[2]) * base + indices[3]

  return {
    icons,
    indices,
    canonical: icons.join('-'),
    numericId,
  }
}

/** Encode a base-18 numeric join code ID [0..104975] back into 4 icons. */
export function encodeJoinCodeId(numericId: number): ParsedJoinCode {
  const base = EDU_JOIN_CODE_ICONS.length
  const max = base ** 4
  if (!Number.isInteger(numericId) || numericId < 0 || numericId >= max) {
    throw new Error(`join code numericId out of range [0, ${max - 1}]: ${numericId}`)
  }
  let n = numericId
  const d3 = n % base
  n = Math.floor(n / base)
  const d2 = n % base
  n = Math.floor(n / base)
  const d1 = n % base
  n = Math.floor(n / base)
  const d0 = n % base
  return parseJoinCode([
    EDU_JOIN_CODE_ICONS[d0]!,
    EDU_JOIN_CODE_ICONS[d1]!,
    EDU_JOIN_CODE_ICONS[d2]!,
    EDU_JOIN_CODE_ICONS[d3]!,
  ])
}

export interface EduSignalingOptions {
  /** Bearer token from EducationAuth (Entra / Edu service token) */
  accessToken?: string
  /** Optional override for the Edu cloud discovery endpoint */
  discoveryEndpoint?: string
  /** Optional local mapping of canonical join code -> direct host/port/networkId (for LAN/sandbox testing) */
  localOverrides?: Record<string, { host: string; port: number; nethernetNetworkId?: string; worldName?: string }>
  fetchImpl?: typeof fetch
}

const DEFAULT_DISCOVERY_ENDPOINT = process.env.MC_EDU_DISCOVERY_ENDPOINT ?? ''

/**
 * Resolve a 4-picture Education join code to a NetherNet WebRTC session descriptor.
 */
export async function resolveEducationJoinCode(
  codeInput: string | EduJoinIcon[],
  opts: EduSignalingOptions = {},
): Promise<ResolvedEduSession> {
  const joinCode = parseJoinCode(codeInput)

  const override = opts.localOverrides?.[joinCode.canonical]
  if (override) {
    return {
      joinCode,
      transport: 'nethernet',
      host: override.host,
      port: override.port,
      nethernetNetworkId: override.nethernetNetworkId,
      worldName: override.worldName,
      source: 'local_override',
    }
  }

  if (!opts.accessToken) {
    throw new Error(
      `Resolving cloud Education join code "${joinCode.canonical}" requires an authenticated Entra ID / M365 Education token (set offline: false or provide a localOverride for LAN testing).`,
    )
  }

  const fetchImpl = opts.fetchImpl ?? fetch
  const baseUrl = (opts.discoveryEndpoint ?? DEFAULT_DISCOVERY_ENDPOINT).replace(/\/$/, '')
  if (!baseUrl || new URL(baseUrl).protocol !== 'https:')
    throw new Error('Configure a verified HTTPS MC_EDU_DISCOVERY_ENDPOINT')
  const url = `${baseUrl}/${encodeURIComponent(joinCode.canonical)}`

  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${opts.accessToken}`,
      accept: 'application/json',
      'x-edu-join-indices': joinCode.indices.join(','),
    },
  })

  if (!res.ok) {
    throw new Error(
      'Education discovery failed: ' +
        res.status +
        `(note: cloud discovery payload/endpoint may require one-time verification with a live M365 org account)`,
    )
  }

  const data = (await res.json()) as any
  const host = data.host ?? data.ipAddress
  const port = Number(data.port ?? 19132)
  if (typeof host !== 'string' || !host.trim() || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid Education discovery host or port')
  return {
    joinCode,
    transport: data.transport === 'raknet' ? 'raknet' : 'nethernet',
    host,
    port,
    nethernetNetworkId: data.networkId ?? data.nethernetNetworkId ?? data.sessionId,
    signallingUrl: data.signallingUrl ?? data.signalingUrl,
    iceServers: Array.isArray(data.iceServers) ? data.iceServers : undefined,
    hostName: data.hostName,
    worldName: data.worldName,
    protocolVersion: data.protocolVersion,
    source: 'edu_discovery',
  }
}

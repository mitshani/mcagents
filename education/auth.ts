import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Microsoft Entra ID (M365 School / Organization) OAuth 2.0 Device Code authentication
 * + Minecraft Education service token exchange + local owner-only cache,
 * plus instant offline/local bypass for LAN / `bedrock_server_edu` servers.
 *
 * NOTE: The Entra ID Device Code flow (`login.microsoftonline.com`) uses standard RFC 8628
 * endpoints. The secondary Minecraft Education service token exchange endpoint
 * (`MC_EDU_TOKEN_ENDPOINT`) requires a live school/org M365 account to verify exact claim
 * scopes end-to-end and can be overridden via environment variable without code changes.
 */

export interface EducationAuthConfig {
  /** Microsoft Entra tenant ID or 'organizations' (default) / 'common' */
  tenantId?: string
  /** Registered Azure AD / Minecraft Education public client ID */
  clientId?: string
  /** OAuth scopes requested from Entra ID */
  scopes?: string[]
  serviceEndpoint?: string
  /** Path to cached refresh/access token JSON */
  cachePath?: string
  /** Offline mode bypasses Entra ID entirely */
  offline?: boolean
  /** Callback invoked with device-code instructions when interactive sign-in is required */
  onDeviceCode?: (prompt: DeviceCodePrompt) => void
  /** Optional custom fetch implementation (useful for unit tests) */
  fetchImpl?: typeof fetch
}

export interface DeviceCodePrompt {
  userCode: string
  deviceCode: string
  verificationUri: string
  expiresIn: number
  interval: number
  message: string
}

export interface CachedEduTokens {
  tenantId: string
  clientId: string
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresAt: number
  eduServiceToken?: string
  eduServiceExpiresAt?: number
  userPrincipalName?: string
  organizationTenantId?: string
}

export interface EduAuthSession {
  mode: 'offline' | 'entra'
  username: string
  accessToken?: string
  eduServiceToken?: string
  tenantId?: string
  expiresAt?: number
  /** Indicates whether live Edu service token exchange succeeded vs Entra-only token */
  serviceTokenVerified: boolean
}

const DEFAULT_CLIENT_ID = process.env.MC_EDU_CLIENT_ID ?? ''
const DEFAULT_TENANT = process.env.MC_EDU_TENANT_ID ?? 'organizations'
const DEFAULT_SCOPES = ['openid', 'profile', 'offline_access', 'User.Read']
const DEFAULT_EDU_SERVICE_ENDPOINT = process.env.MC_EDU_TOKEN_ENDPOINT ?? ''

export function defaultEduCachePath(): string {
  return process.env.MC_EDU_TOKEN_CACHE ?? join(homedir(), '.mcagents', 'edu-auth-cache.json')
}

export class EducationAuth {
  private readonly tenantId: string
  private readonly clientId: string
  private readonly scopes: string[]
  private readonly cachePath: string
  private readonly fetchImpl: typeof fetch
  private readonly onDeviceCode?: (prompt: DeviceCodePrompt) => void

  constructor(private readonly cfg: EducationAuthConfig = {}) {
    this.tenantId = cfg.tenantId ?? DEFAULT_TENANT
    this.clientId = cfg.clientId ?? DEFAULT_CLIENT_ID
    this.scopes = cfg.scopes ?? DEFAULT_SCOPES
    this.cachePath = cfg.cachePath ?? defaultEduCachePath()
    this.fetchImpl = cfg.fetchImpl ?? fetch
    this.onDeviceCode = cfg.onDeviceCode
  }

  /** Load cached tokens from disk if present and structurally valid. */
  async loadCache(): Promise<CachedEduTokens | null> {
    try {
      const raw = await readFile(this.cachePath, 'utf8')
      const parsed = JSON.parse(raw) as CachedEduTokens
      if (
        parsed?.tenantId !== this.tenantId ||
        parsed.clientId !== this.clientId ||
        !parsed.accessToken ||
        !Number.isFinite(parsed.expiresAt)
      )
        return null
      return parsed
    } catch {
      return null
    }
  }

  /** Persist tokens to disk with owner-only permissions (0600). */
  async saveCache(tokens: CachedEduTokens): Promise<void> {
    await mkdir(dirname(this.cachePath), { recursive: true })
    const temp = this.cachePath + '.' + crypto.randomUUID()
    await writeFile(temp, JSON.stringify(tokens), { mode: 0o600, flag: 'wx' })
    await rename(temp, this.cachePath)
  }

  /** Request a Microsoft Entra ID OAuth 2.0 Device Code (RFC 8628). */
  async requestDeviceCode(): Promise<DeviceCodePrompt> {
    const url = `https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/devicecode`
    const body = new URLSearchParams({
      client_id: this.clientId,
      scope: this.scopes.join(' '),
    })
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    const data = (await res.json()) as any
    if (!res.ok || data.error) {
      throw new Error(`Entra device code failed: ${data.error_description ?? data.error ?? res.status}`)
    }
    return {
      userCode: String(data.user_code),
      deviceCode: String(data.device_code),
      verificationUri: String(data.verification_uri ?? 'https://microsoft.com/devicelogin'),
      expiresIn: Number(data.expires_in ?? 900),
      interval: Number(data.interval ?? 5),
      message: String(data.message ?? `Visit ${data.verification_uri} and enter ${data.user_code}`),
    }
  }

  /** Poll Entra ID token endpoint until user completes device sign-in or timeout expires. */
  async pollDeviceCode(prompt: DeviceCodePrompt, timeoutMs?: number): Promise<CachedEduTokens> {
    const url = `https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`
    const deadline = Date.now() + (timeoutMs ?? prompt.expiresIn * 1000)
    let pollMs = Math.max(1000, prompt.interval * 1000)

    while (Date.now() < deadline) {
      const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: this.clientId,
        device_code: prompt.deviceCode,
      })
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      })
      const data = (await res.json()) as any

      if (res.ok && data.access_token) {
        const claims = decodeJwtClaims(data.id_token ?? data.access_token)
        const tokens: CachedEduTokens = {
          tenantId: this.tenantId,
          clientId: this.clientId,
          accessToken: data.access_token,
          refreshToken: data.refresh_token,
          idToken: data.id_token,
          expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
          userPrincipalName: claims?.preferred_username ?? claims?.upn,
          organizationTenantId: claims?.tid,
        }
        await this.saveCache(tokens)
        return tokens
      }

      if (data.error === 'authorization_pending') {
        await new Promise((r) => setTimeout(r, pollMs))
        continue
      }
      if (data.error === 'slow_down') {
        pollMs += 5000
        await new Promise((r) => setTimeout(r, pollMs))
        continue
      }
      throw new Error(`Entra token poll failed: ${data.error_description ?? data.error ?? res.status}`)
    }
    throw new Error('Entra device code sign-in timed out')
  }

  /** Refresh an expired access token using the cached refresh token. */
  async refreshAccessToken(cached: CachedEduTokens): Promise<CachedEduTokens> {
    if (!cached.refreshToken) throw new Error('no refresh_token available in cache')
    const url = `https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: this.clientId,
      refresh_token: cached.refreshToken,
      scope: this.scopes.join(' '),
    })
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
    const data = (await res.json()) as any
    if (!res.ok || !data.access_token) {
      throw new Error(`Entra refresh failed: ${data.error_description ?? data.error ?? res.status}`)
    }
    const updated: CachedEduTokens = {
      ...cached,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? cached.refreshToken,
      idToken: data.id_token ?? cached.idToken,
      expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
    }
    await this.saveCache(updated)
    return updated
  }

  /**
   * Exchange an Entra ID access token for a Minecraft Education service session token.
   * Note: Live response shape depends on an active M365 Education license/tenant;
   * callers should verify with a real org account on first live cloud join.
   */
  async exchangeForEduServiceToken(tokens: CachedEduTokens): Promise<{ token: string; expiresAt: number }> {
    const endpoint = this.cfg.serviceEndpoint ?? DEFAULT_EDU_SERVICE_ENDPOINT
    if (!endpoint || new URL(endpoint).protocol !== 'https:')
      throw new Error('Configure a verified HTTPS MC_EDU_TOKEN_ENDPOINT')
    const res = await this.fetchImpl(endpoint, {
      redirect: 'error',
      method: 'POST',
      headers: {
        authorization: `Bearer ${tokens.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        tenantId: tokens.organizationTenantId ?? tokens.tenantId,
        idToken: tokens.idToken,
      }),
    })
    if (!res.ok) {
      throw new Error('Education token exchange failed: ' + res.status)
    }
    const data = (await res.json()) as any
    const token = String(data.token ?? data.accessToken ?? data.serviceToken ?? '')
    if (!token) throw new Error('Education service token response missing token field')
    const expiresAt = Date.now() + Number(data.expiresIn ?? 3600) * 1000
    await this.saveCache({ ...tokens, eduServiceToken: token, eduServiceExpiresAt: expiresAt })
    return { token, expiresAt }
  }

  /**
   * Resolve an authenticated Education session:
   * - Offline mode returns immediately without network calls.
   * - Online mode reuses valid cached tokens, auto-refreshes expired tokens, or initiates Device Code flow.
   */
  async authenticate(username: string): Promise<EduAuthSession> {
    if (this.cfg.offline !== false) {
      return { mode: 'offline', username, serviceTokenVerified: false }
    }

    if (!this.clientId) throw new Error('Set MC_EDU_CLIENT_ID to a registered public client')
    let tokens = await this.loadCache()
    const now = Date.now()

    if (tokens && tokens.expiresAt <= now + 60_000) {
      try {
        tokens = await this.refreshAccessToken(tokens)
      } catch {
        tokens = null
      }
    }

    if (!tokens) {
      const prompt = await this.requestDeviceCode()
      this.onDeviceCode?.(prompt)
      tokens = await this.pollDeviceCode(prompt)
    }

    let eduServiceToken = tokens.eduServiceToken
    let serviceTokenVerified = Boolean(eduServiceToken && (tokens.eduServiceExpiresAt ?? 0) > now + 60_000)

    if (!serviceTokenVerified) {
      try {
        const exchanged = await this.exchangeForEduServiceToken(tokens)
        eduServiceToken = exchanged.token
        serviceTokenVerified = true
      } catch {
        eduServiceToken = undefined
        serviceTokenVerified = false
      }
    }

    return {
      mode: 'entra',
      username: tokens.userPrincipalName?.split('@')[0] ?? username,
      accessToken: tokens.accessToken,
      eduServiceToken,
      tenantId: tokens.organizationTenantId ?? tokens.tenantId,
      expiresAt: tokens.expiresAt,
      serviceTokenVerified,
    }
  }
}

function decodeJwtClaims(jwt?: string): Record<string, any> | null {
  if (!jwt) return null
  const parts = jwt.split('.')
  if (parts.length < 2) return null
  try {
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

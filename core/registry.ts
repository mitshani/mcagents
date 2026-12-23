import type { Edition, PlayerDriver } from './types.js'

export interface BotSession {
  botId: string
  edition: Edition
  driver: PlayerDriver
  host: string
  port: number
  connectedAt: number
}

/**
 * Multi-bot session registry supporting concurrent named bots across
 * Java, Bedrock, and Education while keeping backwards compatibility with
 * single-session calls that pass only `edition`.
 */
export class BotRegistry {
  private sessions = new Map<string, BotSession>()
  private defaultByEdition = new Map<Edition, string>()

  register(session: BotSession): void {
    this.sessions.set(session.botId, session)
    if (!this.defaultByEdition.has(session.edition) || session.botId === session.edition) {
      this.defaultByEdition.set(session.edition, session.botId)
    }
  }

  get(edition: Edition = 'java', botId?: string): BotSession {
    const key = botId ?? this.defaultByEdition.get(edition) ?? edition
    const s = this.sessions.get(key)
    if (!s) {
      throw new Error(
        botId ? `no bot session "${botId}"; call mc_connect first` : `no ${edition} session; call mc_connect first`,
      )
    }
    return s
  }

  find(edition: Edition = 'java', botId?: string): BotSession | undefined {
    const key = botId ?? this.defaultByEdition.get(edition) ?? edition
    return this.sessions.get(key)
  }

  byId(botId: string): BotSession | undefined {
    return this.sessions.get(botId)
  }

  remove(edition: Edition = 'java', botId?: string): BotSession | undefined {
    const key = botId ?? this.defaultByEdition.get(edition) ?? edition
    const existing = this.sessions.get(key)
    if (!existing) return undefined
    this.sessions.delete(key)
    if (this.defaultByEdition.get(existing.edition) === key) {
      const replacement = [...this.sessions.values()].find((s) => s.edition === existing.edition)
      if (replacement) this.defaultByEdition.set(existing.edition, replacement.botId)
      else this.defaultByEdition.delete(existing.edition)
    }
    return existing
  }

  list(): BotSession[] {
    return [...this.sessions.values()]
  }
}

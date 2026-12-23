import { skills } from '../core/skills.js'
import vm from 'node:vm'
import type { PlayerDriver } from '../core/types.js'

/**
 * Code Mode: one tool call, many actions.
 *
 * Instead of asking a model for ten tool calls to walk somewhere and build
 * something, it writes one async JavaScript snippet against the live players.
 * The globals are deliberately small and data-only:
 *
 *   mc.java     PlayerDriver | undefined   the connected Java player
 *   mc.bedrock  PlayerDriver | undefined   the connected Bedrock player
 *   mc.bot(id) and mc.skills
 *   bot         PlayerDriver | undefined   the player named by the call's botId
 *   sleep(ms)   Promise<void>
 *   fetch       global fetch
 *
 * The snippet runs in a fresh vm context per call: no module access, no
 * require, and console output goes to stderr so it can never corrupt the
 * stdio MCP stream. This is trusted-local tooling, not a security boundary:
 * the process already has the player's credentials and server access.
 */
export interface CodeApi {
  drivers: Partial<Record<'java' | 'bedrock' | 'education', PlayerDriver>>
  bot?: (id: string) => PlayerDriver
  current?: PlayerDriver
}

export interface CodeResult {
  result: unknown
  logs: string[]
  ms: number
}

export async function runCode(code: string, api: CodeApi, timeoutMs = 15000): Promise<CodeResult> {
  const logs: string[] = []
  const capture = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === 'string' ? a : safeString(a))).join(' '))
  }

  const sandbox: Record<string, unknown> = {
    mc: {
      java: api.drivers.java,
      bedrock: api.drivers.bedrock,
      education: api.drivers.education,
      bot: api.bot,
      skills,
    },
    bot: api.current,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(ms, 60000)))),
    fetch,
    console: { log: capture, info: capture, warn: capture, error: capture, debug: capture },
    JSON,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Promise,
    Map,
    Set,
    BigInt,
    RegExp,
    Error,
    TypeError,
    Intl,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
  }

  const context = vm.createContext(sandbox)
  const script = new vm.Script(`(async () => {\n${code}\n})()`, { filename: 'mc_code.js' })
  const started = Date.now()

  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`mc_code timed out after ${timeoutMs}ms`)), timeoutMs)
  })

  try {
    const promise = script.runInContext(context, { timeout: Math.min(timeoutMs, 5000) }) as Promise<unknown>
    const result = await Promise.race([promise, timeout])
    return { result: jsonSafe(result), logs, ms: Date.now() - started }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Make a value survive JSON.stringify: undefined → null, cycles → "[circular]". */
function jsonSafe(value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'bigint') return value.toString()
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) => {
        if (typeof v === 'bigint') return v.toString()
        return v
      }),
    )
  } catch {
    return safeString(value)
  }
}

function safeString(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

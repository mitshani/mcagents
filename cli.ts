#!/usr/bin/env -S node --import tsx
/**
 * mcagents CLI - quick environment checks before an agent tries to play.
 *
 *   mcagents doctor          check this machine + the configured servers
 *   mcagents capabilities    print the per-edition capability matrix
 *
 * Every check is read-only: nothing joins a world, nothing changes a server
 * setting. A failing check prints the exact fix, not just "error".
 */
import net from 'node:net'
import { createRequire } from 'node:module'
import bedrock from 'bedrock-protocol'

const require = createRequire(import.meta.url)

const env = process.env
const cfg = {
  java: {
    host: env.MC_JAVA_HOST ?? '127.0.0.1',
    port: Number(env.MC_JAVA_PORT ?? 25566),
  },
  bedrock: {
    host: env.MC_BEDROCK_HOST ?? '127.0.0.1',
    port: Number(env.MC_BEDROCK_PORT ?? 19132),
    version: env.MC_BEDROCK_VERSION ?? '1.26.60',
  },
}

const USE_COLOR = process.stdout.isTTY && !env.NO_COLOR
const c = (code: string, s: string) => (USE_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s)
const green = (s: string) => c('32', s)
const red = (s: string) => c('31', s)
const yellow = (s: string) => c('33', s)
const dim = (s: string) => c('2', s)
const bold = (s: string) => c('1', s)

interface Check {
  name: string
  ok: boolean
  detail?: string
  fix?: string
  warn?: boolean
}

function report(section: string, checks: Check[]) {
  console.log(`\n${bold(section)}`)
  for (const chk of checks) {
    const mark = chk.warn ? yellow('WARN') : chk.ok ? green(' OK ') : red('FAIL')
    console.log(`  [${mark}] ${chk.name}${chk.detail ? dim(` - ${chk.detail}`) : ''}`)
    if (!chk.ok && chk.fix) console.log(`         ${dim('fix:')} ${chk.fix}`)
  }
}

function tcp(host: string, port: number, timeoutMs = 2500): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    const done = (err: string | null) => {
      socket.destroy()
      resolve(err)
    }
    socket.setTimeout(timeoutMs, () => done(`timeout after ${timeoutMs}ms`))
    socket.once('connect', () => done(null))
    socket.once('error', (e: NodeJS.ErrnoException) => done(e.code ?? e.message))
  })
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ])
}

/** Version of an installed package, tolerating "exports" maps that hide package.json. */
function packageVersion(dep: string): string | null {
  const path = require('node:path')
  const fs = require('node:fs')
  const candidates = [dep, `${dep}/package.json`, `${dep}/server/mcp.js`, `${dep}/index.js`]
  for (const candidate of candidates) {
    let resolved: string
    try {
      resolved = require.resolve(candidate)
    } catch {
      continue
    }
    let dir = path.dirname(resolved)
    for (let i = 0; i < 6; i++) {
      const pkgPath = path.join(dir, 'package.json')
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
        if (pkg.name === dep) return pkg.version ?? 'unknown'
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

async function doctorRuntime(): Promise<Check[]> {
  const checks: Check[] = []
  const major = Number(process.versions.node.split('.')[0])
  checks.push({
    name: 'node >= 20',
    ok: major >= 20,
    detail: `node ${process.version}`,
    fix: 'install Node 20 or newer',
  })
  for (const dep of [
    'mineflayer',
    'bedrock-protocol',
    'minecraft-data',
    '@modelcontextprotocol/server',
    '@modelcontextprotocol/node',
  ]) {
    const version = packageVersion(dep)
    checks.push({
      name: `dependency ${dep}`,
      ok: Boolean(version),
      detail: version ?? 'not installed',
      fix: 'pnpm install',
    })
  }
  // The NetherNet patch is what lets discovery run without a compiled raknet-native.
  let patched = false
  try {
    const src = require('node:fs').readFileSync(
      require.resolve('bedrock-protocol/src/createClient.js'),
      'utf8',
    ) as string
    patched = /new \(initRaknet\('raknet-native'\)\.RakClient\)/.test(src)
  } catch {
    patched = false
  }
  checks.push({
    name: 'bedrock-protocol NetherNet patch',
    ok: patched,
    detail: patched ? 'applied (patches/bedrock-protocol@3.61.0.patch)' : 'not applied',
    fix: 'pnpm install (patchedDependencies in package.json)',
    warn: false,
  })
  return checks
}

async function doctorJava(): Promise<Check[]> {
  const { host, port } = cfg.java
  const checks: Check[] = []
  const err = await tcp(host, port)
  checks.push({
    name: `java server ${host}:${port}`,
    ok: err === null,
    detail: err ?? 'reachable',
    fix: 'start Paper/Spigot, or set MC_JAVA_HOST / MC_JAVA_PORT',
  })

  let version = 'unknown'
  try {
    const data = require('minecraft-data') as (v: string) => any
    const latest = data('1.21.11')
    version = latest ? `1.21.11 supported (protocol ${latest.version.version})` : 'unknown'
  } catch {
    version = 'minecraft-data lookup failed'
  }
  checks.push({
    name: 'java client version support',
    ok: version.startsWith('1.21.11'),
    detail: `${version}; newer servers need ViaVersion`,
  })

  return checks
}

async function doctorBedrock(): Promise<Check[]> {
  const { host, port, version } = cfg.bedrock
  const checks: Check[] = []
  const err = await tcp(host, port)
  // NetherNet is UDP/WebRTC; a refused TCP connect still tells us the host is alive.
  checks.push({
    name: `bedrock host ${host}:${port}`,
    ok: err === null || err === 'ECONNREFUSED',
    detail: err === null ? 'tcp listener present' : `tcp ${err} (expected: NetherNet is UDP)`,
    warn: true,
  })

  let pingDetail = 'no response'
  let pingOk = false
  try {
    const res: any = await withTimeout(
      (bedrock as any).ping({
        host,
        port,
        version,
        transport: 'nethernet',
        nethernet: { signalling: 'lan' },
        timeout: 5000,
      }),
      8000,
      'nethernet ping',
    )
    pingOk = Boolean(res)
    pingDetail = `motd=${res?.motd ?? '?'} version=${res?.version ?? '?'} players=${res?.playersOnline ?? '?'} transport=${res?.transport ?? 'nethernet'}`
  } catch (e) {
    pingDetail = e instanceof Error ? e.message : String(e)
  }
  checks.push({
    name: 'nethernet discovery ping',
    ok: pingOk,
    detail: pingDetail,
    fix: 'start a Bedrock server with transport=nethernet, or point MC_BEDROCK_HOST at one',
  })
  return checks
}

async function doctor(json: boolean) {
  const sections: Record<string, Check[]> = {
    runtime: await doctorRuntime(),
    java: await doctorJava(),
    bedrock: await doctorBedrock(),
  }
  if (json) {
    console.log(JSON.stringify(sections, null, 2))
  } else {
    console.log(bold('mcagents doctor'))
    for (const [name, checks] of Object.entries(sections)) report(name, checks)
    const failed = Object.values(sections)
      .flat()
      .filter((x) => !x.ok && !x.warn).length
    console.log(
      failed === 0
        ? `\n${green('ready')} - no blocking problems. Warnings are known limits, see docs/ARCHITECTURE.md.`
        : `\n${red(`${failed} blocking problem(s)`)} - fix the FAIL lines above.`,
    )
  }
  const blocking = Object.values(sections)
    .flat()
    .filter((x) => !x.ok && !x.warn).length
  process.exit(blocking === 0 ? 0 : 1)
}

function capabilities() {
  console.log(`${bold('mcagents capabilities')}

Java, Bedrock and Education: client gameplay, scans and PNG views. See docs/ARCHITECTURE.md for limits.
${dim('Full matrix: docs/ARCHITECTURE.md')}`)
}

const [cmd = 'doctor', ...rest] = process.argv.slice(2)
switch (cmd) {
  case 'doctor':
    await doctor(rest.includes('--json'))
    break
  case 'capabilities':
  case 'caps':
    capabilities()
    break
  case 'help':
  case '--help':
  case '-h':
    console.log(`mcagents - headless Minecraft players for agents

  mcagents doctor [--json]   check runtime, Java and Bedrock readiness
  mcagents capabilities      print the per-edition capability matrix
  mcagents help              this message

Environment:
  MC_JAVA_HOST/PORT
  MC_BEDROCK_HOST/PORT/VERSION

MCP over stdio:           pnpm mcp
REST API + MCP over HTTP: pnpm mcp:http`)
    break
  default:
    console.error(`unknown command: ${cmd} (try: mcagents help)`)
    process.exit(2)
}

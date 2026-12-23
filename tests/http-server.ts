import { spawn } from 'node:child_process'

/** Start mcp/http.ts on a test port and wait until it answers. */
export async function startServer(port: number, env: Record<string, string> = {}) {
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['--import', 'tsx', 'mcp/http.ts'], {
    env: { ...process.env, MC_HTTP_PORT: String(port), ...env },
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error(`server exited with ${child.exitCode}`)
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return { base, stop: () => child.kill('SIGTERM') }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  child.kill('SIGKILL')
  throw new Error('http server did not become healthy')
}

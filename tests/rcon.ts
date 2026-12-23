import net from 'node:net'

/**
 * Minimal Minecraft RCON client (Java Edition).
 * Used ONLY by test harnesses for fixture setup.
 * NEVER used inside player gameplay actions.
 */
export class Rcon {
  private socket: net.Socket | null = null
  private id = 0
  private buf = Buffer.alloc(0)
  private pending = new Map<number, (value: string) => void>()

  constructor(
    private readonly host = '127.0.0.1',
    private readonly port = 25575,
    private readonly password = '',
  ) {}

  connect(timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port })
      this.socket = socket
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('rcon connect timeout'))
      }, timeoutMs)
      socket.once('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      socket.on('data', (chunk) => this.onData(chunk as Buffer))
      socket.once('connect', async () => {
        clearTimeout(timer)
        try {
          await this.send(3, this.password)
          resolve()
        } catch (e) {
          reject(e)
        }
      })
    })
  }

  send(type: number, body: string): Promise<string> {
    const socket = this.socket
    if (!socket) throw new Error('rcon not connected')
    const id = ++this.id
    const payload = Buffer.from(body, 'utf8')
    const packet = Buffer.alloc(14 + payload.length)
    packet.writeInt32LE(10 + payload.length, 0)
    packet.writeInt32LE(id, 4)
    packet.writeInt32LE(type, 8)
    payload.copy(packet, 12)
    packet.writeUInt8(0, 12 + payload.length)
    packet.writeUInt8(0, 13 + payload.length)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`rcon timeout for ${body}`))
      }, 8000)
      this.pending.set(id, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      socket.write(packet)
    })
  }

  async command(cmd: string): Promise<string> {
    return this.send(2, cmd)
  }

  close() {
    this.socket?.end()
    this.socket = null
  }

  private onData(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk])
    while (this.buf.length >= 12) {
      const len = this.buf.readInt32LE(0)
      if (this.buf.length < len + 4) return
      const id = this.buf.readInt32LE(4)
      const body = this.buf.subarray(12, 4 + len - 2).toString('utf8')
      this.buf = this.buf.subarray(len + 4)
      const done = this.pending.get(id)
      if (done && id !== -1) {
        this.pending.delete(id)
        done(body)
      }
    }
  }
}

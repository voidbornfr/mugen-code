/**
 * Built-in Discord Rich Presence (IPC) client using Node's native net.Socket.
 * Zero external dependencies — speaks Discord's local IPC binary protocol
 * (\\?\pipe\discord-ipc-0..9 on Windows, $XDG_RUNTIME_DIR/discord-ipc-0 on Unix).
 */
import net from 'node:net'
import path from 'node:path'

const DEFAULT_CLIENT_ID = '1582644004376412202'
const OP_HANDSHAKE = 0
const OP_FRAME = 1
const OP_CLOSE = 2

function encodeFrame(opcode, payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8')
  const buf = Buffer.allocUnsafe(8 + json.length)
  buf.writeUInt32LE(opcode, 0)
  buf.writeUInt32LE(json.length, 4)
  json.copy(buf, 8)
  return buf
}

function pipePath(index) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${index}`
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp'
  return path.join(dir, `discord-ipc-${index}`)
}

class DiscordRpcClient {
  constructor() {
    this.socket = null
    this.connected = false
    this.connecting = false
    this.enabled = true
    this.clientId = DEFAULT_CLIENT_ID
    this.startedAt = Math.floor(Date.now() / 1000)
    this.lastActivity = null
    this.retryTimer = null
  }

  configure({ enabled, clientId }) {
    const nextEnabled = enabled !== false
    const nextId = String(clientId || '').trim() || DEFAULT_CLIENT_ID
    const changed = nextEnabled !== this.enabled || nextId !== this.clientId
    this.enabled = nextEnabled
    this.clientId = nextId
    if (!this.enabled) {
      this.disconnect()
      return
    }
    if (changed) {
      this.disconnect()
      this.connect()
    }
  }

  async connect() {
    if (!this.enabled || this.connected || this.connecting) return false
    this.connecting = true
    try {
      for (let i = 0; i < 10; i++) {
        const ok = await this._tryPipe(i)
        if (ok) {
          this.connected = true
          this.connecting = false
          if (this.lastActivity) this.setActivity(this.lastActivity)
          return true
        }
      }
      this.connecting = false
      this._scheduleRetry()
      return false
    } catch {
      this.connecting = false
      this._scheduleRetry()
      return false
    }
  }

  _tryPipe(index) {
    return new Promise((resolve) => {
      const sock = net.createConnection(pipePath(index))
      const timer = setTimeout(() => {
        sock.destroy()
        resolve(false)
      }, 1200)

      sock.once('error', () => {
        clearTimeout(timer)
        sock.destroy()
        resolve(false)
      })

      sock.once('connect', () => {
        sock.write(encodeFrame(OP_HANDSHAKE, { v: 1, client_id: this.clientId }))
      })

      sock.once('data', (chunk) => {
        clearTimeout(timer)
        let ok = false
        try {
          if (chunk.length >= 8) {
            const len = chunk.readUInt32LE(4)
            const msg = JSON.parse(chunk.subarray(8, 8 + len).toString('utf8'))
            ok = msg?.evt === 'READY' || msg?.cmd === 'DISPATCH'
            if (!ok && msg?.data?.message) this.lastError = msg.data.message
          }
        } catch {
          ok = true
        }
        if (!ok) {
          sock.destroy()
          resolve(false)
          return
        }
        this.lastError = ''
        this.socket = sock
        sock.on('data', (d) => {
          try {
            if (d.length >= 8) {
              const len = d.readUInt32LE(4)
              const msg = JSON.parse(d.subarray(8, 8 + len).toString('utf8'))
              if (msg?.evt === 'ERROR' && msg?.data?.message) this.lastError = msg.data.message
            }
          } catch {}
        })
        sock.on('error', () => this._handleDrop())
        sock.on('close', () => this._handleDrop())
        resolve(true)
      })
    })
  }

  _handleDrop() {
    this.connected = false
    this.socket = null
    this._scheduleRetry()
  }

  _scheduleRetry() {
    if (!this.enabled || this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.enabled && !this.connected) void this.connect()
    }, 30_000)
    this.retryTimer.unref?.()
  }

  setActivity({ details, state } = {}) {
    this.lastActivity = { details, state }
    if (!this.enabled) return
    if (!this.connected || !this.socket) {
      void this.connect()
      return
    }
    try {
      const payload = {
        cmd: 'SET_ACTIVITY',
        args: {
          pid: process.pid,
          activity: {
            details: String(details || 'Coding with MUGEN').slice(0, 128),
            state: String(state || 'Beyond the ordinary').slice(0, 128),
            timestamps: { start: this.startedAt },
            assets: {
              large_image: 'mugen',
              large_text: 'MUGEN',
            },
            buttons: [
              { label: 'Join MUGEN Discord', url: 'https://discord.gg/2g4jgZj8sh' },
            ],
          },
        },
        nonce: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      }
      this.socket.write(encodeFrame(OP_FRAME, payload))
    } catch {
      this._handleDrop()
    }
  }

  status() {
    return {
      enabled: this.enabled,
      connected: this.connected,
      clientId: this.clientId,
      error: this.lastError || '',
    }
  }

  disconnect() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.socket) {
      try {
        this.socket.write(encodeFrame(OP_CLOSE, {}))
        this.socket.destroy()
      } catch {}
    }
    this.socket = null
    this.connected = false
    this.connecting = false
  }
}

export const discordRpc = new DiscordRpcClient()

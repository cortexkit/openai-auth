// Hand-rolled WebSocket client over Bun.connect.
//
// Purpose: native WebSocket implementations fix the HTTP upgrade header ORDER and
// own the RFC 6455 frame codec, so they cannot speak the wire the way Codex's
// Rust tokio-tungstenite client does. This client writes the upgrade bytes and
// frames by hand, giving full control of header order + framing, which surfaces
// Codex-style incremental streaming that native WebSocket implementations can
// suppress.
//
// Opt-in via CORTEXKIT_OPENAI_AUTH_RAW_WS=1. permessage-deflate is intentionally NOT
// negotiated; plain text frames keep the codec simple.
//
// Implements only the subset of the WebSocket interface the plugin consumes:
// addEventListener/removeEventListener for "open"|"message"|"error"|"close",
// send(string), close(), and a `url` field. Text frames only on receive.

import { checkServerIdentity, type PeerCertificate } from 'node:tls'
import { dumpDiagnostic } from './dump'
import { rejectedUpgradeEvent, rejectedUpgradeStatus } from './raw-ws-upgrade'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// Codex (tokio-tungstenite) application-header order. WS control headers
// (host/connection/upgrade/sec-websocket-version/sec-websocket-key) are written
// first by us in Codex's exact order; Sec-WebSocket-Extensions would go last but
// we omit it (no permessage-deflate).
const CODEX_APP_HEADER_ORDER = [
  'chatgpt-account-id',
  'authorization',
  'user-agent',
  'originator',
  'openai-beta',
  'version',
  'x-codex-beta-features',
  'x-codex-turn-metadata',
  'x-client-request-id',
  'session-id',
  'thread-id',
  'x-codex-window-id',
]

type Listener = (event: unknown) => void

type BunSocket = {
  write(data: Uint8Array | string): number
  end(): void
  /** False on a TLS socket whose certificate was refused. */
  authorized?: boolean
  getPeerCertificate?(): PeerCertificate | null
}

type BunConnect = (opts: unknown) => Promise<unknown>

type BunGlobal = typeof globalThis & {
  Bun?: {
    connect?: unknown
  }
}

export class RawWebSocket {
  url: string
  readyState = 0 // CONNECTING
  private socket: BunSocket | undefined
  /** Nothing is written before this, not even a close frame. */
  private mayWrite = false
  private readonly sessionID: string | undefined
  private listeners: Record<string, Set<Listener>> = {
    open: new Set(),
    message: new Set(),
    error: new Set(),
    close: new Set(),
  }
  private rxBuffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0)
  private handshakeDone = false
  private upgradeFailureEmitted = false
  private expectedAccept = ''
  // message reassembly across fragmented frames
  private fragOpcode = 0
  private fragChunks: Uint8Array<ArrayBufferLike>[] = []
  private writeQueue: Uint8Array[] = []

  constructor(
    url: string,
    headers: Record<string, string>,
    options?: { sessionID?: string },
  ) {
    this.url = url
    this.sessionID = options?.sessionID
    void this.connect(url, headers)
  }

  addEventListener(
    type: string,
    fn: Listener,
    _opts?: { once?: boolean },
  ): void {
    this.listeners[type]?.add(fn)
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners[type]?.delete(fn)
  }
  /** Close code and reason from the peer's close frame, if one arrived. */
  private peerClose: { code: number; reason: string } | undefined
  private closeEmitted = false

  /** Emit at most one close event, so the first reported code is the one kept. */
  private emitClose(code: number, reason: string): void {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.emit('close', { code, reason })
  }

  private emit(type: string, event: unknown): void {
    for (const fn of [...(this.listeners[type] ?? [])]) {
      try {
        fn(event)
      } catch {
        // listener errors must not crash the socket loop
      }
    }
  }

  private async connect(
    url: string,
    headers: Record<string, string>,
  ): Promise<void> {
    const u = new URL(url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:'))
    const host = u.hostname
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
    const path = `${u.pathname}${u.search}`
    const keyBytes = crypto.getRandomValues(new Uint8Array(16))
    const key = Buffer.from(keyBytes).toString('base64')
    const acceptDigest = await crypto.subtle.digest(
      'SHA-1',
      new TextEncoder().encode(key + WS_GUID),
    )
    this.expectedAccept = Buffer.from(new Uint8Array(acceptDigest)).toString(
      'base64',
    )

    const lower: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
    // Build the upgrade in Codex's exact byte order.
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${host}`,
      `Connection: Upgrade`,
      `Upgrade: websocket`,
      `Sec-WebSocket-Version: 13`,
      `Sec-WebSocket-Key: ${key}`,
    ]
    for (const name of CODEX_APP_HEADER_ORDER) {
      if (lower[name] !== undefined)
        lines.push(`${canonical(name)}: ${lower[name]}`)
    }
    for (const [k, v] of Object.entries(headers)) {
      if (
        !CODEX_APP_HEADER_ORDER.includes(k.toLowerCase()) &&
        k.toLowerCase() !== 'content-length'
      ) {
        lines.push(`${k}: ${v}`)
      }
    }
    const request = `${lines.join('\r\n')}\r\n\r\n`

    try {
      void this.log('connect_start', {
        host,
        port,
        tls: u.protocol === 'https:',
      })
      const connectFn = (globalThis as BunGlobal).Bun?.connect as
        | BunConnect
        | undefined
      if (!connectFn) throw new Error('Bun.connect is not available')
      const secure = u.protocol === 'https:'
      const start = (s: BunSocket) => {
        // The caller can give up while the connection is being made.
        if (this.readyState !== 0) {
          s.end()
          return
        }
        this.mayWrite = true
        this.enqueueWrite(new TextEncoder().encode(request))
      }
      this.socket = (await connectFn({
        hostname: host,
        port,
        tls: secure
          ? { serverName: host, rejectUnauthorized: true }
          : undefined,
        socket: {
          // On a TLS socket this comes before the server's certificate.
          open: (s: BunSocket) => {
            this.socket = s
            if (!secure) start(s)
          },
          // Bun 1.3 calls the handshake a success, and the socket authorized,
          // even when it reports a certificate error here, and it doesn't
          // check the host name at all. So everything is checked again before
          // the upgrade, which carries the account's token.
          ...(secure && {
            handshake: (s: BunSocket, ok: boolean, error: unknown) => {
              if (this.mayWrite) return
              const refusal =
                error || !ok || s.authorized === false || hostNameError(host, s)
              if (refusal) this.refuseServer(s, refusal)
              else start(s)
            },
          }),
          data: (_s: unknown, d: Uint8Array) => this.onData(d),
          drain: () => this.flushWrites(),
          error: (_s: unknown, e: unknown) => {
            if (this.emitRejectedUpgrade(true)) return
            this.readyState = 3
            const message = e instanceof Error ? e.message : String(e)
            void this.log('socket_error', { message })
            this.emit('error', { message })
          },
          close: () => {
            if (this.emitRejectedUpgrade(true)) return
            this.readyState = 3
            void this.log('socket_close')
            // 1006 means "closed with no code" and is a last resort. The peer's
            // own code says why it hung up, and callers act on it, so a parsed
            // close frame wins even though the TCP close lands first.
            this.emitClose(
              this.peerClose?.code ?? 1006,
              this.peerClose?.reason ?? 'socket closed',
            )
          },
        },
      })) as BunSocket
    } catch (e) {
      this.readyState = 3
      const message = e instanceof Error ? e.message : String(e)
      void this.log('connect_exception', { message })
      this.emit('error', { message })
    }
  }

  /** Ends a connection whose server could not be verified, with nothing sent. */
  private refuseServer(socket: BunSocket, reason: unknown): void {
    if (this.readyState === 0) {
      this.readyState = 3
      const { code } = reason as { code?: unknown }
      const message = `WebSocket TLS handshake refused${typeof code === 'string' ? ` (${code})` : ''}`
      void this.log('handshake_refused', { message })
      this.emit('error', { message, code, tlsRefused: true })
    }
    // Last, because end() can run the close handler synchronously, and its
    // bare 1006 would hide the reason.
    socket.end()
  }

  private onData(d: Uint8Array): void {
    this.rxBuffer = concat(this.rxBuffer, d)
    if (!this.handshakeDone) {
      const text = Buffer.from(this.rxBuffer).toString('latin1')
      const idx = text.indexOf('\r\n\r\n')
      if (idx === -1) return
      const headerText = text.slice(0, idx)
      const statusLine = headerText.split('\r\n')[0] ?? ''
      const acceptMatch = headerText.match(/sec-websocket-accept:\s*(\S+)/i)
      const status = rejectedUpgradeStatus(statusLine)
      if (status !== 101) {
        if (status === undefined) {
          this.readyState = 3
          try {
            this.socket?.end()
          } catch {
            /* ignore */
          }
          void this.log('upgrade_failed', { statusLine })
          this.emit('error', { message: `WS upgrade failed: ${statusLine}` })
          return
        }
        if (!this.emitRejectedUpgrade()) return
        try {
          this.socket?.end()
        } catch {
          /* ignore */
        }
        return
      }
      if (!acceptMatch || acceptMatch[1] !== this.expectedAccept) {
        this.readyState = 3
        try {
          this.socket?.end()
        } catch {
          /* ignore */
        }
        void this.log('accept_mismatch', { statusLine })
        this.emit('error', {
          message: 'WS upgrade Sec-WebSocket-Accept mismatch',
        })
        return
      }
      this.handshakeDone = true
      this.readyState = 1
      this.rxBuffer = this.rxBuffer.slice(idx + 4)
      void this.log('open', { statusLine })
      this.emit('open', {})
    }
    this.drainFrames()
  }

  private emitRejectedUpgrade(finalizePartial = false): boolean {
    if (this.upgradeFailureEmitted) return true
    if (this.handshakeDone) return false
    const headerEnd = Buffer.from(this.rxBuffer).indexOf('\r\n\r\n')
    if (headerEnd === -1) return false
    const errorEvent = rejectedUpgradeEvent(
      this.rxBuffer,
      headerEnd,
      finalizePartial,
    )
    if (!errorEvent) return false
    this.upgradeFailureEmitted = true
    this.readyState = 3
    void this.log('upgrade_failed', {
      status: errorEvent.status,
      partial: finalizePartial,
    })
    this.emit('error', errorEvent)
    return true
  }

  private drainFrames(): void {
    // RFC 6455 frame parsing for server->client (never masked).
    for (;;) {
      const buf = this.rxBuffer
      if (buf.length < 2) return
      const b0 = buf[0]!
      const b1 = buf[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = (buf[2]! << 8) | buf[3]!
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = 0
        for (let i = 0; i < 8; i++) len = len * 256 + buf[2 + i]!
        offset = 10
      }
      if (masked) offset += 4 // shouldn't happen server->client
      if (buf.length < offset + len) return
      const payload = buf.slice(offset, offset + len)
      this.rxBuffer = buf.slice(offset + len)
      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Uint8Array): void {
    if (opcode === 0x9) {
      // ping -> pong (echo payload), masked
      this.writeFrame(0xa, payload)
      return
    }
    if (opcode === 0xa) return // pong
    if (opcode === 0x8) {
      // close
      let code = 1005
      let reason = ''
      if (payload.length >= 2) {
        code = (payload[0]! << 8) | payload[1]!
        reason = Buffer.from(payload.slice(2)).toString('utf-8')
      }
      this.readyState = 3
      // Recorded before end(): that call can run the TCP close handler
      // synchronously, and it reads this to avoid reporting a bare 1006.
      this.peerClose = { code, reason }
      try {
        this.socket?.end()
      } catch {
        /* ignore */
      }
      void this.log('close_frame', { code, reason })
      this.emitClose(code, reason)
      return
    }
    // data frame: 0x1 text, 0x2 binary, 0x0 continuation
    if (opcode === 0x1 || opcode === 0x2) {
      this.fragOpcode = opcode
      this.fragChunks = [payload]
    } else if (opcode === 0x0) {
      this.fragChunks.push(payload)
    }
    if (!fin) return
    const full = concatAll(this.fragChunks)
    this.fragChunks = []
    if (this.fragOpcode === 0x1) {
      const text = Buffer.from(full).toString('utf-8')
      this.emit('message', { data: text })
    }
  }

  send(data: string): void {
    if (this.readyState !== 1) return
    this.writeFrame(0x1, new TextEncoder().encode(data))
  }

  private writeFrame(opcode: number, payload: Uint8Array): void {
    const len = payload.length
    const mask = crypto.getRandomValues(new Uint8Array(4))
    let header: number[]
    if (len < 126) header = [0x80 | opcode, 0x80 | len]
    else if (len < 65536)
      header = [0x80 | opcode, 0x80 | 126, (len >> 8) & 0xff, len & 0xff]
    else {
      header = [0x80 | opcode, 0x80 | 127]
      for (let i = 7; i >= 0; i--) header.push((len / 2 ** (8 * i)) & 0xff)
    }
    const masked = new Uint8Array(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i % 4]!
    const frame = new Uint8Array(header.length + 4 + len)
    frame.set(header, 0)
    frame.set(mask, header.length)
    frame.set(masked, header.length + 4)
    try {
      this.enqueueWrite(frame)
    } catch {
      /* socket gone */
    }
  }

  private enqueueWrite(data: Uint8Array): void {
    this.writeQueue.push(data)
    this.flushWrites()
  }

  private flushWrites(): void {
    const socket = this.socket
    if (!socket || !this.mayWrite) return
    while (this.writeQueue.length > 0) {
      const next = this.writeQueue[0]!
      const written = socket.write(next)
      if (written < next.length) {
        this.writeQueue[0] = next.slice(written)
        void this.log('write_backpressure', {
          written,
          remaining: next.length - written,
        })
        return
      }
      this.writeQueue.shift()
    }
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 2
    try {
      this.writeFrame(0x8, new Uint8Array([0x03, 0xe8])) // 1000
      this.socket?.end()
    } catch {
      /* ignore */
    }
    this.readyState = 3
  }

  private log(event: string, data?: Record<string, unknown>): Promise<void> {
    return dumpDiagnostic({
      component: 'raw-ws-bun',
      event,
      sessionID: this.sessionID,
      url: this.url,
      ...data,
    })
  }
}

/** The error of a certificate that names another host, or of one that can't be read. */
function hostNameError(host: string, socket: BunSocket): unknown {
  try {
    const certificate = socket.getPeerCertificate?.()
    if (!certificate) return true
    return checkServerIdentity(host.replace(/^\[|\]$/g, ''), certificate)
  } catch (error) {
    return error ?? true
  }
}

function canonical(lower: string): string {
  // Match Codex's header casing for the few that aren't all-lowercase on the wire.
  return lower
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.length
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

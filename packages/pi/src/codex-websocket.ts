import { AsyncLocalStorage } from 'node:async_hooks'
import {
  type PiCodexWireSession,
  piCodexAccountId,
  shapePiCodexUpgrade,
  shapePiCodexWebSocketFrame,
} from './codex-wire.ts'
import { RawWebSocket } from './raw-ws-node.ts'

type WebSocketOptions = string | string[] | { headers?: Record<string, string> }
type WebSocketArgs = [url: string | URL, options?: WebSocketOptions]
type GlobalWebSocketSlot = { WebSocket?: unknown }
const global = globalThis as unknown as GlobalWebSocketSlot

type WebSocketAttempt = {
  /** Match the SDK's original URL so other socket constructors pass through. */
  sdkUrl: string
  endpoint: string
  token: string
  owner: object
  session: PiCodexWireSession | undefined
  /** Must resolve before each frame is written; a rejection sends nothing. */
  beforeSend?: (() => Promise<void>) | undefined
  markSend?(): void
  onSend(
    headers: Headers,
    frame: string,
    url: string,
    body: Record<string, unknown> | undefined,
    socket: symbol,
  ): void
  onMessage(data: string): void
  /** Sees a socket error before pi-ai keeps only its message. */
  onError?(error: unknown): void
}

type ScopedAttempt = WebSocketAttempt & {
  cacheKey?: string | undefined
  settled: boolean
}

const attemptScope = new AsyncLocalStorage<ScopedAttempt>()
const cachedSockets = new Map<string, PiRawCodexWebSocket>()

function cacheKey({ session, token }: WebSocketAttempt): string | undefined {
  if (!session) return
  // pi-ai keys the cache by the original session ID and the nested JWT claim,
  // not by the prompt_cache_key sent on the wire or the plugin's routing account ID.
  const accountId = piCodexAccountId(token)
  if (accountId) return JSON.stringify([session.threadID, accountId])
}

export function retireIdlePiCodexWebSocket(): void {
  const attempt = attemptScope.getStore()
  if (!attempt?.cacheKey) return
  cachedSockets.get(attempt.cacheKey)?.retireIfIdle(attempt)
}

export function withPiCodexWebSocketAttempt<
  T extends { result(): Promise<unknown> },
>(attempt: WebSocketAttempt, run: () => T): T {
  const scoped = { ...attempt, cacheKey: cacheKey(attempt), settled: false }
  return attemptScope.run(scoped, () => {
    retireIdlePiCodexWebSocket()
    const finish = () => {
      scoped.settled = true
    }
    try {
      const stream = run()
      // pi-ai releases the socket before publishing its terminal stream event.
      void stream.result().then(finish, finish)
      return stream
    } catch (error) {
      finish()
      throw error
    }
  })
}

let installCount = 0
let originalWebSocket: unknown

class PiRawCodexWebSocket extends RawWebSocket {
  private readonly socketId = Symbol()
  private readonly binding: Pick<
    WebSocketAttempt,
    'endpoint' | 'token' | 'owner'
  >
  private readonly cacheKey?: string
  private activeAttempt?: ScopedAttempt
  private readonly upgradeHeaders: Record<string, string>

  constructor(attempt: ScopedAttempt, headers: Record<string, string>) {
    const { endpoint, token, owner, cacheKey } = attempt
    const upgradeHeaders = shapePiCodexUpgrade(headers, attempt.session)
    super(endpoint, upgradeHeaders)
    this.upgradeHeaders = upgradeHeaders
    this.binding = { endpoint, token, owner }
    // An open incumbent means pi-ai opened this as a temporary socket while
    // the cached connection was busy. It must not displace the cached one.
    if (cacheKey && cachedSockets.get(cacheKey)?.readyState !== 1) {
      this.cacheKey = cacheKey
      this.addEventListener('close', () => this.forget())
    }
    this.addEventListener('error', (event) =>
      (this.activeAttempt ?? attempt).onError?.(event),
    )
    this.addEventListener('message', (event) => {
      const data = (event as { data?: unknown } | null)?.data
      if (typeof data === 'string') this.activeAttempt?.onMessage(data)
    })
  }

  private matches(attempt: WebSocketAttempt): boolean {
    return (
      attempt.owner === this.binding.owner &&
      attempt.endpoint === this.binding.endpoint &&
      attempt.token === this.binding.token
    )
  }

  retireIfIdle(attempt: ScopedAttempt): void {
    if (
      this.readyState === 1 &&
      this.activeAttempt?.settled &&
      !this.matches(attempt)
    ) {
      this.close()
    }
  }

  private forget(): void {
    if (this.cacheKey && cachedSockets.get(this.cacheKey) === this)
      cachedSockets.delete(this.cacheKey)
  }

  override close(): void {
    this.forget()
    super.close()
  }

  override send(data: string): void {
    const attempt = attemptScope.getStore()
    if (!attempt || !this.matches(attempt)) {
      // This is a transport guard, not a provider error to show the user.
      throw new Error()
    }
    // pi-ai has acquired the socket by the first send. An aborted handshake
    // never gets here and must not replace the cached entry.
    if (!this.activeAttempt && this.cacheKey && this.readyState === 1)
      cachedSockets.set(this.cacheKey, this)
    this.activeAttempt = attempt
    const { frame, body } = shapePiCodexWebSocketFrame(data, attempt.session)
    const write = () => {
      attempt.markSend?.()
      super.send(frame)
      attempt.onSend(
        new Headers(this.upgradeHeaders),
        frame,
        this.binding.endpoint,
        body,
        this.socketId,
      )
    }
    if (!attempt.beforeSend) {
      write()
      return
    }
    void attempt.beforeSend().then(
      () => {
        // The caller can abort, or the peer can close, during the check.
        if (this.readyState === 1) write()
      },
      (error: unknown) => {
        // pi-ai retries a socket error over HTTP but treats an error frame as
        // final. It adds its listeners just after this synchronous call, so
        // deliver the frame in a later task.
        setTimeout(() =>
          this.emit('message', {
            data: JSON.stringify({
              type: 'error',
              message: error instanceof Error ? error.message : undefined,
            }),
          }),
        )
      },
    )
  }
}

const shim: typeof PiRawCodexWebSocket = new Proxy(PiRawCodexWebSocket, {
  construct(target, args: WebSocketArgs, newTarget) {
    const [url, options] = args
    const attempt = attemptScope.getStore()
    if (installCount && attempt && String(url) === attempt.sdkUrl) {
      const headers =
        options && typeof options === 'object' && !Array.isArray(options)
          ? (options.headers ?? {})
          : {}
      if (
        new Headers(headers).get('authorization') === `Bearer ${attempt.token}`
      )
        return Reflect.construct(target, [attempt, headers], newTarget)
    }

    // Bun's pi-ai constructor can retain this shim after the global is restored.
    const original = installCount ? originalWebSocket : global.WebSocket
    if (typeof original !== 'function' || original === shim) {
      throw new TypeError(
        'WebSocket transport is not available in this runtime',
      )
    }
    return Reflect.construct(original, args)
  },
})

export function installRawCodexWebSocket(): () => void {
  if (installCount++ === 0) {
    originalWebSocket = global.WebSocket
    global.WebSocket = shim
  }
  let installed = true
  return () => {
    if (!installed) return
    installed = false
    if (--installCount === 0) {
      if (global.WebSocket === shim) global.WebSocket = originalWebSocket
      originalWebSocket = undefined
    }
  }
}

import { connect } from 'node:net'

/**
 * Closes a Codex WebSocket whose network path is lost.
 *
 * A lost path sends no FIN or reset, so OpenCode 2 cannot tell it from a slow
 * model until the chunk timeout ends the turn after 300 s. A shorter chunk
 * timeout would also end good replies: the model can be silent for minutes. An
 * unanswered ping separates the two.
 *
 * OpenCode 2 gives plugins no access to the socket, but it reads
 * `globalThis.WebSocket` for each new one.
 */

/** Silence before our own ping. The ping decides, so this only bounds the wait. */
const QUIET_MS = 15_000
/**
 * Time for the answer. It arrives behind any frame that is still on its way,
 * and only whole frames are visible here, so this must cover the transfer of a
 * large frame on a slow link: 1 MB needs 300 kbit/s.
 */
const PROBE_MS = 30_000
/** Time for a new connection to open, and the pause between two tries. */
const REACH_MS = 5_000

const REGISTRY = Symbol.for('cortexkit.openai-auth.socket-watch')

type NativeWebSocket = typeof globalThis.WebSocket
/** Bun's client socket. Other runtimes have no ping or terminate. */
type BunSocket = WebSocket & { ping?: () => void; terminate: () => void }

export type SocketWatchOptions = {
  /** Whether a new socket's URL is this location's Codex endpoint. */
  owns: (url: string) => boolean
  onDead?: (fields: { quiet_ms: number }) => void
  /** Whether a new connection to the socket's endpoint opens now. */
  reachable?: (
    url: string,
    timeoutMs: number,
    closed: AbortSignal,
  ) => Promise<boolean>
  timing?: { quietMs: number; probeMs: number }
}

/** Carried by the wrapper, so an older and a newer plugin copy share it. */
type Registry = {
  native: NativeWebSocket
  /** The global that the newest copy installed. */
  wrapper?: NativeWebSocket
  locations: Set<SocketWatchOptions>
}
type Wrapped = NativeWebSocket & { [REGISTRY]?: Registry }

let wrapper: NativeWebSocket | undefined

export function isCodexSocket(url: string, endpoint: string): boolean {
  try {
    const socket = new URL(url)
    const codex = new URL(endpoint)
    return (
      socket.protocol === codex.protocol.replace(/^http/, 'ws') &&
      socket.host === codex.host &&
      socket.pathname.replace(/\/$/, '') === codex.pathname.replace(/\/$/, '')
    )
  } catch {
    return false
  }
}

async function tcpReachable(
  url: string,
  timeoutMs: number,
  closed: AbortSignal,
): Promise<boolean> {
  const { hostname, port, protocol } = new URL(url)
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const probe = connect({
    host: hostname.replace(/^\[|\]$/g, ''),
    port: Number(port) || (protocol === 'wss:' ? 443 : 80),
  })
  probe.unref()
  const timer = setTimeout(resolve, timeoutMs, false)
  timer.unref?.()
  // The lost socket may have data in this same loop turn. Let it read first.
  probe.once('connect', () => setImmediate(resolve, true).unref())
  probe.on('error', () => resolve(false))
  const stop = () => resolve(false)
  closed.addEventListener('abort', stop)
  return promise.finally(() => {
    closed.removeEventListener('abort', stop)
    clearTimeout(timer)
    probe.destroy()
  })
}

/** The watch lasts as long as the socket: the host keeps sockets over an update. */
function watch(socket: BunSocket, options: SocketWatchOptions) {
  if (!socket.ping) return
  const { quietMs, probeMs } = options.timing ?? {
    quietMs: QUIET_MS,
    probeMs: PROBE_MS,
  }
  let lastAt = performance.now()
  // Silence proves nothing about a server that has never answered a ping.
  let answers = false
  let stage: 'idle' | 'pinged' | 'last read' | 'lost' = 'idle'
  let timer: ReturnType<typeof setTimeout> | undefined
  const closed = new AbortController()
  const arm = (ms: number) => {
    timer = setTimeout(check, ms)
    timer.unref?.()
  }
  const heard = () => {
    lastAt = performance.now()
    // An answer ends the wait for it, so the next ping counts from now.
    if (stage === 'pinged' || stage === 'last read') {
      clearTimeout(timer)
      arm(quietMs)
    }
    stage = 'idle'
  }
  const check = async () => {
    if (socket.readyState !== socket.OPEN) return
    const quiet = performance.now() - lastAt
    if (quiet < quietMs) return arm(quietMs - quiet)
    if (!answers) return arm(quietMs)
    if (stage === 'idle') {
      stage = 'pinged'
      socket.ping?.()
      return arm(probeMs)
    }
    if (stage === 'pinged') {
      // After a blocked event loop this timer runs before the loop reads an
      // answer that already arrived. Give it one turn to do that.
      stage = 'last read'
      return arm(Math.min(1_000, probeMs / 10))
    }
    // In an outage a cut only does harm: OpenCode 2 keeps a session on HTTP
    // after one failed connect. Wait until a new connection can open.
    stage = 'lost'
    const reachMs = Math.min(REACH_MS, probeMs)
    const open = await (options.reachable ?? tcpReachable)(
      socket.url,
      reachMs,
      closed.signal,
    ).catch(() => false)
    if (socket.readyState !== socket.OPEN) return
    if (stage !== 'lost') return arm(quietMs)
    if (!open) return arm(reachMs)
    options.onDead?.({ quiet_ms: Math.round(performance.now() - lastAt) })
    // The path cannot carry a closing handshake. This raises close code 1006,
    // which the host and the retry hook already continue from.
    socket.terminate()
  }
  for (const event of ['message', 'ping', 'pong'] as const)
    socket.addEventListener(event as 'message', heard)
  socket.addEventListener('pong' as 'message', () => {
    answers = true
  })
  socket.addEventListener('open', () => {
    heard()
    socket.ping?.()
    arm(quietMs)
  })
  socket.addEventListener('close', () => {
    clearTimeout(timer)
    closed.abort()
  })
}

function wrap(registry: Registry): NativeWebSocket {
  const wrapped: NativeWebSocket = new Proxy(registry.native, {
    construct(target, args, newTarget) {
      const socket = Reflect.construct(
        target,
        args,
        newTarget === wrapped ? target : newTarget,
      ) as BunSocket
      // The host asked for a socket, so a failing check must not cost it one.
      try {
        for (const location of registry.locations) {
          if (!location.owns(socket.url)) continue
          watch(socket, location)
          break
        }
      } catch {}
      return socket
    },
    get: (target, key) =>
      key === REGISTRY ? registry : Reflect.get(target, key),
  })
  return wrapped
}

/** Watches this location's new Codex sockets until the returned function runs. */
export function installSocketWatch(options: SocketWatchOptions): () => void {
  const current = globalThis.WebSocket as Wrapped
  // A class that other code built on our wrapper inherits the registry. Its
  // sockets are watched already, so only a global that is ours is replaced.
  const found = current[REGISTRY]
  const registry: Registry = found ?? {
    native: current,
    locations: new Set<SocketWatchOptions>(),
  }
  // A newer copy takes over the wrapper of an older one with its locations.
  if (!found || (current === registry.wrapper && current !== wrapper)) {
    wrapper = wrap(registry)
    registry.wrapper = wrapper
    globalThis.WebSocket = wrapper
  }
  registry.locations.add(options)
  return () => {
    registry.locations.delete(options)
    if (
      registry.locations.size === 0 &&
      globalThis.WebSocket === registry.wrapper
    )
      globalThis.WebSocket = registry.native
  }
}

import { afterEach, expect, test } from 'bun:test'
import { installSocketWatch, isCodexSocket } from '../v2/socket-watch'
import { startTcpRelay } from './fixtures/tcp-relay'

/**
 * The probe time is what a busy test machine may stall for without looking
 * like a lost path, so keep it well above one scheduling delay.
 */
const TIMING = { quietMs: 150, probeMs: 400 }
const release: Array<() => unknown> = []
afterEach(async () => {
  for (const step of release.splice(0).reverse()) await step()
})

/** A Codex-like server that sends one message and then nothing. */
async function silentServer(
  options: { pingEveryMs?: number; answersPings?: boolean; rate?: number } = {},
) {
  const seen = {
    pings: 0,
    onPing: undefined as ((send: (text: string) => void) => void) | undefined,
    send: undefined as ((text: string) => void) | undefined,
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, self) =>
      self.upgrade(request) ? undefined : new Response('no'),
    websocket: {
      sendPings: false,
      idleTimeout: 0,
      open(socket) {
        socket.send('first')
        seen.send = (text) => void socket.send(text)
        if (!options.pingEveryMs) return
        const timer = setInterval(() => socket.ping(), options.pingEveryMs)
        release.push(() => clearInterval(timer))
      },
      message() {},
      ping(socket) {
        seen.pings++
        seen.onPing?.((text) => socket.send(text))
      },
    },
  })
  const relay = await startTcpRelay(server.port!, {
    // An unmasked pong frame starts with 0x8a.
    drop: (chunk) => options.answersPings === false && chunk[0] === 0x8a,
    rate: options.rate,
  })
  release.push(() => server.stop(true))
  release.push(() => relay.stop())
  return { seen, relay, url: `ws://127.0.0.1:${relay.port}/codex/responses` }
}

function install(
  options: Partial<Parameters<typeof installSocketWatch>[0]> = {},
) {
  const cuts: Array<{ quiet_ms: number }> = []
  const dispose = installSocketWatch({
    owns: () => true,
    onDead: (fields) => cuts.push(fields),
    timing: TIMING,
    ...options,
  })
  release.push(dispose)
  return { cuts, dispose }
}

/** Opens a socket as OpenCode 2 does: through the global constructor at call time. */
async function open(url: string) {
  const socket = new globalThis.WebSocket(url) as WebSocket & {
    terminate(): void
  }
  release.push(() => socket.terminate())
  const messages: string[] = []
  const closed = Promise.withResolvers<{ code: number }>()
  const first = Promise.withResolvers<void>()
  socket.addEventListener('message', (event) => {
    messages.push(String(event.data))
    first.resolve()
  })
  socket.addEventListener('close', (event) =>
    closed.resolve({ code: event.code }),
  )
  const pong = Promise.withResolvers<void>()
  socket.addEventListener('pong' as 'message', () => pong.resolve())
  await first.promise
  return {
    socket,
    messages,
    closed: closed.promise,
    pong: pong.promise,
    until: (count: number) => waitFor(() => messages.length >= count),
  }
}

async function waitFor(done: () => boolean, ms = 4_000) {
  const end = performance.now() + ms
  while (!done()) {
    if (performance.now() > end) throw new Error(`not done in ${ms} ms`)
    await Bun.sleep(5)
  }
}

const within = <T>(work: Promise<T>, ms: number) =>
  Promise.race([work, Bun.sleep(ms).then(() => 'open' as const)])

test('closes a socket whose network path is lost, after the data that arrived', async () => {
  const { cuts } = install()
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  expect(await within(client.closed, 5_000)).toEqual({ code: 1006 })
  expect(client.messages).toEqual(['first'])
  expect(cuts).toHaveLength(1)
  expect(cuts[0]!.quiet_ms).toBeGreaterThanOrEqual(
    TIMING.quietMs + TIMING.probeMs,
  )
})

test('keeps a silent socket open while the server pings it', async () => {
  const { cuts } = install({ timing: { quietMs: 1_000, probeMs: 100 } })
  const server = await silentServer({ pingEveryMs: 50 })
  const client = await open(server.url)
  expect(await within(client.closed, 1_500)).toBe('open')
  expect(cuts).toEqual([])
  // Only the ping that asks, on open, whether this server answers.
  expect(server.seen.pings).toBe(1)
})

test('never closes a socket whose server does not answer pings', async () => {
  const { cuts } = install()
  const server = await silentServer({ answersPings: false })
  const client = await open(server.url)
  expect(await within(client.closed, 1_000)).toBe('open')
  expect(cuts).toEqual([])
  expect(server.seen.pings).toBeGreaterThan(0)
})

test('keeps a silent socket open while the server answers our ping', async () => {
  const { cuts } = install()
  const server = await silentServer()
  const client = await open(server.url)
  // Each ping after the one on open follows an answer to the one before it.
  await waitFor(() => server.seen.pings >= 4)
  expect(client.socket.readyState).toBe(WebSocket.OPEN)
  expect(cuts).toEqual([])
})

// The ping timer is due at probeMs. A loop that stops for a little longer than
// that, or for much longer, must still read an answer that already arrived.
for (const late of [1.1, 3])
  test(`does not blame the path for an event loop blocked for ${late} probe times`, async () => {
    const { cuts } = install()
    const server = await silentServer()
    const client = await open(server.url)
    await client.pong
    const blocked = Promise.withResolvers<void>()
    server.seen.onPing = () => {
      server.seen.onPing = undefined
      Bun.sleepSync(TIMING.probeMs * late)
      blocked.resolve()
    }
    await blocked.promise
    expect(await within(client.closed, 600)).toBe('open')
    expect(cuts).toEqual([])
  })

test('keeps a socket open while a large frame holds back the answer', async () => {
  const { cuts } = install({ timing: { quietMs: 150, probeMs: 3_000 } })
  // The frame needs a third of the probe time on this link.
  const frame = 'x'.repeat(1_000_000)
  const server = await silentServer({ rate: 1_000 })
  const client = await open(server.url)
  await client.pong
  server.seen.onPing = (send) => {
    server.seen.onPing = undefined
    send(frame)
  }
  await client.until(2)
  expect(await within(client.closed, 500)).toBe('open')
  expect(client.messages).toEqual(['first', frame])
  expect(cuts).toEqual([])
})

// OpenCode 2 keeps a session on HTTP after one failed WebSocket connect.
test('closes a lost socket only when a new connection can open', async () => {
  const { cuts } = install()
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  server.relay.refuse()
  expect(await within(client.closed, 1_000)).toBe('open')
  expect(cuts).toEqual([])
  server.relay.accept()
  expect(await within(client.closed, 5_000)).toEqual({ code: 1006 })
  expect(cuts).toHaveLength(1)
})

test('goes on watching a socket that outlives the outage', async () => {
  const { cuts } = install()
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  server.relay.refuse()
  expect(await within(client.closed, 900)).toBe('open')
  server.relay.thaw()
  server.seen.send?.('back')
  // The watch hears the server again, so an open path is no reason to cut.
  await client.until(2)
  expect(client.messages).toEqual(['first', 'back'])
  server.relay.accept()
  expect(await within(client.closed, 600)).toBe('open')
  expect(cuts).toEqual([])
  server.relay.freeze()
  expect(await within(client.closed, 5_000)).toEqual({ code: 1006 })
})

/** Loses the path and holds the try for a new connection until `open` runs. */
async function lostWhileTrying() {
  let tried = Promise.withResolvers<void>()
  let answer = Promise.withResolvers<boolean>()
  const { cuts } = install({
    reachable: () => {
      tried.resolve()
      return answer.promise
    },
  })
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  await tried.promise
  return {
    cuts,
    server,
    client,
    answer: () => answer.resolve(true),
    nextTry() {
      tried = Promise.withResolvers<void>()
      answer = Promise.withResolvers<boolean>()
      return tried.promise
    },
  }
}

test('keeps a socket that comes back during the try, and watches it again', async () => {
  const { cuts, server, client, answer, nextTry } = await lostWhileTrying()
  server.relay.thaw()
  server.seen.send?.('back')
  await client.until(2)
  expect(client.messages).toEqual(['first', 'back'])
  answer()
  const again = nextTry()
  expect(await within(client.closed, 600)).toBe('open')
  expect(cuts).toEqual([])
  server.relay.freeze()
  expect(await within(again, 5_000)).toBeUndefined()
})

test('does not report a socket that closes during the try', async () => {
  const { cuts, client, answer } = await lostWhileTrying()
  client.socket.close()
  answer()
  await within(client.closed, 300)
  expect(cuts).toEqual([])
})

test('does not cut a socket that is closing', async () => {
  const { cuts } = install()
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  client.socket.close()
  await within(client.closed, 900)
  expect(cuts).toEqual([])
})

test('counts the next ping from the answer to the last one', async () => {
  install({ timing: { quietMs: 100, probeMs: 60_000 } })
  const server = await silentServer()
  await open(server.url)
  // One ping on open. Without that rule, the second is the last for a minute.
  await waitFor(() => server.seen.pings >= 5)
})

test('leaves sockets of other services alone', async () => {
  const { cuts } = install({ owns: () => false })
  const server = await silentServer({ pingEveryMs: 50 })
  const client = await open(server.url)
  await Bun.sleep(TIMING.quietMs)
  expect(server.seen.pings).toBe(0)
  server.relay.freeze()
  expect(await within(client.closed, 1_000)).toBe('open')
  expect(cuts).toEqual([])
})

test('a failing ownership check still gives the host its socket', async () => {
  install({
    owns: () => {
      throw new Error('settings failure')
    },
  })
  const server = await silentServer()
  const client = await open(server.url)
  expect(client.messages).toEqual(['first'])
  expect(server.seen.pings).toBe(0)
})

test('the wrapped constructor keeps the native identity and constants', async () => {
  const native = globalThis.WebSocket
  install()
  expect(globalThis.WebSocket).not.toBe(native)
  expect(globalThis.WebSocket.OPEN).toBe(native.OPEN)
  expect(globalThis.WebSocket.prototype).toBe(native.prototype)
  const server = await silentServer({ pingEveryMs: 50 })
  const client = await open(server.url)
  expect(client.socket).toBeInstanceOf(native)
  expect(client.socket).toBeInstanceOf(globalThis.WebSocket)
})

test('gives every socket of another service to the native constructor as it is', () => {
  const native = globalThis.WebSocket
  const calls: unknown[][] = []
  class Other extends EventTarget {
    static readonly OPEN = 1
    readonly url: string
    constructor(...args: unknown[]) {
      super()
      calls.push(args)
      this.url = String(args[0])
    }
  }
  globalThis.WebSocket = Other as unknown as typeof globalThis.WebSocket
  release.push(() => {
    globalThis.WebSocket = native
  })
  const owned: string[] = []
  install({
    owns: (url) => {
      owned.push(url)
      return false
    },
  })
  const args = ['wss://other.test/a', { headers: { 'x-one': '1' } }] as const
  const socket = new globalThis.WebSocket(...(args as unknown as [string]))
  expect(socket).toBeInstanceOf(Other)
  expect(calls).toEqual([[...args]])
  expect(owned).toEqual(['wss://other.test/a'])
})

test('does not replace a constructor that other code installed later', () => {
  const native = globalThis.WebSocket
  const { dispose } = install()
  class Later extends native {}
  globalThis.WebSocket = Later
  release.push(() => {
    globalThis.WebSocket = native
  })
  dispose()
  expect(globalThis.WebSocket).toBe(Later)
})

test('leaves a class that other code built on the wrapper in place, and watches it once', async () => {
  const native = globalThis.WebSocket
  release.push(() => {
    globalThis.WebSocket = native
  })
  const first = install()
  class Later extends globalThis.WebSocket {}
  globalThis.WebSocket = Later
  const second = install()
  expect(globalThis.WebSocket).toBe(Later)
  const server = await silentServer({ pingEveryMs: 50 })
  const client = await open(server.url)
  await client.pong
  expect(client.socket).toBeInstanceOf(Later)
  expect(server.seen.pings).toBe(1)
  first.dispose()
  second.dispose()
  expect(globalThis.WebSocket).toBe(Later)
})

test('a try for a new connection ends with its socket', async () => {
  let signal: AbortSignal | undefined
  const tried = Promise.withResolvers<void>()
  install({
    reachable: (_url, _timeoutMs, closed) => {
      signal = closed
      tried.resolve()
      return new Promise(() => {})
    },
  })
  const server = await silentServer()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  await tried.promise
  expect(signal?.aborted).toBe(false)
  client.socket.terminate()
  await client.closed
  expect(signal?.aborted).toBe(true)
})

test('the last location to close restores the native constructor', () => {
  const native = globalThis.WebSocket
  const first = install()
  const wrapped = globalThis.WebSocket
  const second = install()
  expect(globalThis.WebSocket).toBe(wrapped)
  first.dispose()
  first.dispose()
  expect(globalThis.WebSocket).toBe(wrapped)
  second.dispose()
  expect(globalThis.WebSocket).toBe(native)
})

test('an in-place update replaces the older copy instead of wrapping it', async () => {
  const native = globalThis.WebSocket
  const older = install()
  const copy: typeof import('../v2/socket-watch') = await import(
    `${'../v2/socket-watch'}?copy=${crypto.randomUUID()}`
  )
  const dispose = copy.installSocketWatch({ owns: () => true, timing: TIMING })
  release.push(dispose)
  const newer = globalThis.WebSocket
  older.dispose()
  expect(globalThis.WebSocket).toBe(newer)
  dispose()
  expect(globalThis.WebSocket).toBe(native)
})

test('an older location stays watched when the newer copy leaves first', async () => {
  const native = globalThis.WebSocket
  const server = await silentServer()
  const older = install({ owns: (url) => url === server.url })
  const copy: typeof import('../v2/socket-watch') = await import(
    `${'../v2/socket-watch'}?copy=${crypto.randomUUID()}`
  )
  const dispose = copy.installSocketWatch({ owns: () => false, timing: TIMING })
  release.push(dispose)
  dispose()
  const client = await open(server.url)
  await client.pong
  server.relay.freeze()
  expect(await within(client.closed, 5_000)).toEqual({ code: 1006 })
  expect(older.cuts).toHaveLength(1)
  older.dispose()
  expect(globalThis.WebSocket).toBe(native)
})

test('only the configured Codex endpoint is watched', () => {
  const endpoint = 'https://chatgpt.com/backend-api/codex/responses'
  expect(isCodexSocket(endpoint.replace('https', 'wss'), endpoint)).toBe(true)
  expect(
    isCodexSocket(`${endpoint.replace('https', 'wss')}?a=1`, endpoint),
  ).toBe(true)
  expect(isCodexSocket('wss://api.openai.com/v1/responses', endpoint)).toBe(
    false,
  )
  expect(isCodexSocket('wss://chatgpt.com/other', endpoint)).toBe(false)
  expect(isCodexSocket(endpoint.replace('https', 'ws'), endpoint)).toBe(false)
  expect(
    isCodexSocket('ws://127.0.0.1:4000/codex', 'http://127.0.0.1:4000/codex'),
  ).toBe(true)
  expect(
    isCodexSocket('wss://example.com/backend-api/codex/responses', endpoint),
  ).toBe(false)
  expect(isCodexSocket('not a url', endpoint)).toBe(false)
})

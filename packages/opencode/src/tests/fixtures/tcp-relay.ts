import { type AddressInfo, connect, createServer, type Socket } from 'node:net'

/**
 * A TCP relay that can stop carrying bytes without closing a connection, as a
 * lost network path does: neither end gets data, a FIN or a reset.
 */
export async function startTcpRelay(
  targetPort: number,
  options: {
    freezeAfter?: string
    /** Bytes from the server that never reach the client. */
    drop?: (chunk: Buffer) => boolean
    /** Bytes per millisecond from the server to the client. */
    rate?: number
  } = {},
) {
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1')
    let dead = false
    let delivered = Promise.resolve()
    let sent = ''
    const freeze = (lost: boolean) => {
      dead = lost
    }
    for (const socket of [client, upstream]) {
      sockets.add(socket)
      socket.on('error', () => {})
    }
    freezers.add(freeze)
    client.on('data', (chunk) => {
      if (!dead) upstream.write(chunk)
    })
    upstream.on('data', (chunk) => {
      if (dead || options.drop?.(chunk as Buffer)) return
      if (options.rate) {
        // One ordered byte stream: a pong waits behind the frame before it.
        // Timers of one connection could fire out of order, so they chain.
        const ms = chunk.length / options.rate
        delivered = delivered
          .then(() => new Promise<void>((next) => setTimeout(next, ms)))
          .then(() => void client.write(chunk))
        return
      }
      client.write(chunk)
      if (!options.freezeAfter) return
      // The text can arrive in two chunks.
      sent = sent.slice(-options.freezeAfter.length) + chunk.toString('latin1')
      if (sent.includes(options.freezeAfter)) freeze(true)
    })
    client.on('close', () => {
      freezers.delete(freeze)
      upstream.destroy()
    })
    upstream.on('close', () => {
      if (!dead) client.destroy()
    })
  })
  const freezers = new Set<(lost: boolean) => void>()
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  )
  const port = (server.address() as AddressInfo).port
  // Closing the listener leaves the open connections as they are.
  const refuse = () => void server.close()
  const accept = () => void server.listen(port, '127.0.0.1')
  return {
    port,
    refuse,
    accept,
    freeze() {
      for (const freeze of freezers) freeze(true)
    },
    thaw() {
      for (const freeze of freezers) freeze(false)
    },
    /** Closes every open connection; new ones are still accepted. */
    cut() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    },
    async stop() {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

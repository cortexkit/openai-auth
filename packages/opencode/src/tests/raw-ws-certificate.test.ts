// The raw WebSocket clients write the account's token in their upgrade request,
// so they must know the server before they write anything. Each case counts the
// bytes a local TLS server receives.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:tls'
import {
  LOCALHOST_CERTIFICATE,
  OTHER_HOST_CERTIFICATE,
} from '../../../core/src/tests/fixtures/tls-certificates'
import { createWebSocketFetch } from '../ws-pool'

let dir: string
let server: Server | undefined
let received: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'raw-ws-certificate-'))
  received = ''
})

afterEach(async () => {
  await new Promise<void>((resolve) =>
    server ? server.close(() => resolve()) : resolve(),
  )
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

/** A TLS server that accepts any WebSocket upgrade it is sent. */
async function listen(certificate: { key: string; cert: string }) {
  server = createServer(certificate, (socket) => {
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1')
      const key = /sec-websocket-key: (.+)\r\n/i.exec(received)?.[1]
      if (!key || !received.endsWith('\r\n\r\n')) return
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
          `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
    })
  })
  // A client that refuses the certificate ends the handshake with an error.
  server.on('tlsClientError', () => {})
  await new Promise<void>((resolve) =>
    server?.listen(0, '127.0.0.1', () => resolve()),
  )
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

async function connect(client: string, port: number, trusted?: string) {
  const env: Record<string, string | undefined> = { ...process.env }
  delete env.NODE_EXTRA_CA_CERTS
  if (trusted) {
    env.NODE_EXTRA_CA_CERTS = join(dir, 'ca.pem')
    writeFileSync(env.NODE_EXTRA_CA_CERTS, trusted)
  }
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'fixtures/raw-ws-client.ts'),
      client,
      `wss://localhost:${port}/responses`,
    ],
    { env, stdout: 'pipe', stderr: 'inherit' },
  )
  return JSON.parse(await new Response(child.stdout).text()) as {
    type: string
    code?: unknown
  }
}

for (const client of ['bun', 'node'])
  describe(`the raw WebSocket client over ${client === 'bun' ? 'Bun.connect' : 'node:tls'}`, () => {
    test('sends nothing to a server whose certificate it does not trust', async () => {
      const port = await listen(LOCALHOST_CERTIFICATE)
      const outcome = await connect(client, port)
      expect(received).toBe('')
      expect(outcome.type).toBe('error')
      if (client === 'bun')
        expect(outcome.code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT')
    })

    test('sends nothing to a server whose certificate names another host', async () => {
      const port = await listen(OTHER_HOST_CERTIFICATE)
      const outcome = await connect(client, port, OTHER_HOST_CERTIFICATE.cert)
      expect(received).toBe('')
      expect(outcome.type).toBe('error')
      if (client === 'bun')
        expect(outcome.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    })

    test('upgrades with a server it trusts', async () => {
      const port = await listen(LOCALHOST_CERTIFICATE)
      const outcome = await connect(client, port, LOCALHOST_CERTIFICATE.cert)
      expect(outcome.type).toBe('open')
      expect(received).toContain('authorization: Bearer secret-token')
    })
  })

test('a server the raw client cannot verify is asked over HTTP at once', async () => {
  const port = await listen(LOCALHOST_CERTIFICATE)
  const sent: string[] = []
  const send = createWebSocketFetch({
    rawWebSocket: true,
    httpFetch: (async (input: RequestInfo | URL) => {
      sent.push(String(input))
      return new Response('data: {}\n\n')
    }) as typeof fetch,
  })
  try {
    const url = `https://localhost:${port}/responses`
    const response = await send(url, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-token', 'session-id': 's1' },
      body: JSON.stringify({ model: 'gpt-5.5', stream: true, input: [] }),
    })
    expect(await response.text()).toBe('data: {}\n\n')
    expect(sent).toEqual([url])
    expect(received).toBe('')
  } finally {
    send.close()
  }
})

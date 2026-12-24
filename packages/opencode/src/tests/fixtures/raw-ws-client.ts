/**
 * Connects one raw WebSocket client and prints how it ended. It runs as a
 * process of its own because Bun reads NODE_EXTRA_CA_CERTS only at startup.
 */
import { RawWebSocket as BunRawWebSocket } from '../../raw-ws-bun'
import { RawWebSocket as NodeRawWebSocket } from '../../raw-ws-node'

const [client, url = ''] = process.argv.slice(2)
const RawWebSocket = client === 'node' ? NodeRawWebSocket : BunRawWebSocket
const socket = new RawWebSocket(url, { authorization: 'Bearer secret-token' })
const outcome = await new Promise<{ type: string; code?: unknown }>(
  (resolve) => {
    for (const type of ['open', 'error', 'close'])
      socket.addEventListener(type, (event) =>
        resolve({ type, code: (event as { code?: unknown }).code }),
      )
  },
)
// Bytes already on their way would still reach the server.
await Bun.sleep(100)
socket.close()
console.log(JSON.stringify(outcome))
process.exit(0)

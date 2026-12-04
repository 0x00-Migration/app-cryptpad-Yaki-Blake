/**
 * CryptPad for Dopame OS — acde app backend entry.
 *
 * The acde preload rewrites `server.listen(3000)` into `<ACDE_APP_SOCKETS>/3000.sock`,
 * so the app page reaches this server through same-origin paths only. This file is
 * deliberately thin: every decision lives in `runtime.ts`.
 *
 * `listen()` form (not `export default { fetch }`) is mandatory: the fetch form drops
 * the `upgrade` header, which would silently turn every CryptPad WebSocket into a 200.
 */

import { createServer } from 'node:http'
import { CryptpadRuntime } from './runtime'

const runtime = new CryptpadRuntime()

const server = createServer((req, res) => runtime.handleHttp(req, res))

// CryptPad's realtime channel (netflux over ws) rides on this event.
server.on('upgrade', (req, socket, head) => runtime.handleUpgrade(req, socket, head))

server.on('clientError', (_err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
})

server.listen(3000, () => {
  console.log('[cryptpad] backend listening (acde socket for port 3000)')
})

void runtime.start()

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void runtime.stop().finally(() => process.exit(0))
  })
}

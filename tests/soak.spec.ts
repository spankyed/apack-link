// Throughput soak test: fifty megabytes over a real WebSocket with a mid-frame drop and resume.
// Separated from tests/parts.spec.ts so Stryker mutation runs stay fast while `npm test` and CI run it every time.
import { once as eventOnce } from 'node:events'
import { describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { accept, dial, socket, timers, type Ending, type Frame, type Message } from '../src/index.ts'
import { only } from './support/only.ts'

const sizeOf = (message: Message): number => (typeof message === 'string' ? message.length : message.byteLength)
const tell = (event: unknown): Frame => ({ kind: 'tell', to: 'x', event })

describe('fifty megabytes over a WebSocket', () => {
  it('crosses in parts, arrives whole and in its place, and survives a drop part-way', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 4 * 1024 * 1024 })
    await eventOnce(server, 'listening')
    const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`
    const heard: Frame[] = []
    let accepted = 0
    const take = only(accept((made) => { made.onFrame((frame) => { heard.push(frame) }) }))
    server.on('connection', (ws) => {
      accepted++
      let messages = 0
      // The first connection is cut once some of the frame has arrived.
      if (accepted === 1) ws.on('message', () => { if (++messages === 10) ws.terminate() })
      take(socket(ws))
    })
    const clients: WebSocket[] = []
    const writes: number[] = []
    const window = dial(() => {
      const ws = new WebSocket(url)
      clients.push(ws)
      const transport = socket(ws)
      return { ...transport, send: (message) => { writes.push(sizeOf(message)); transport.send(message) } }
    }, { reopen: { clock: timers } })
    const ended: Ending[] = []
    window.onEnd((ending) => { ended.push(ending) })
    try {
      const big = tell('é'.repeat(25 * 1024 * 1024))
      window.send(tell('before'))
      window.send(big)
      window.send(tell('after'))
      while (heard.length < 3 && !ended.length) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(ended).toEqual([])
      expect(accepted).toBe(2)
      expect(heard).toHaveLength(3)
      expect(heard[0]).toEqual(tell('before'))
      expect(heard[1]).toEqual(big)
      expect(heard[2]).toEqual(tell('after'))
      expect(Math.max(...writes)).toBeLessThan(2 * 1024 * 1024)
    } finally {
      // The window first, so that it opens no more connections while the server closes.
      window.close()
      for (const ws of clients) ws.terminate()
      for (const ws of server.clients) ws.terminate()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 60_000)
})

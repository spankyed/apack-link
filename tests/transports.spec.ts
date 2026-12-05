// Transport adapter edge cases: early message buffering, close-vs-throw resilience, cross-realm ArrayBuffer, and late onClose.
import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { everyOrder } from '@apackdev/orderings'
import { dial, json, listen, memoryPair, port, socket, stream, type DuplexLike, type Ending, type Message, type MessagePortLike, type WebSocketLike } from '../src/index.ts'
import { carried, scheduledPair } from '../src/testing/index.ts'

describe('port() transport hardening', () => {
  it('defers start() until first onData and buffers messages (and close sentinel) arriving before onData', () => {
    let messageHandler: ((event: { readonly data: unknown }) => void) | undefined
    let started = 0
    let portClosed = 0
    const fake: MessagePortLike = {
      postMessage: () => {},
      close: () => { portClosed++ },
      start: () => { started++ },
      addEventListener: (type: 'message' | 'close', listener: ((event: { readonly data: unknown }) => void) | (() => void)) => {
        if (type === 'message') messageHandler = listener as (event: { readonly data: unknown }) => void
      },
    }
    const t = port(fake)
    // start() is NOT called until an onData listener is attached, preventing browser/Electron message loss.
    expect(started).toBe(0)

    // Messages arriving before onData (e.g. on an emitter-style port) are buffered, followed by close sentinel.
    messageHandler!({ data: 'first' })
    messageHandler!({ data: new Uint8Array([1, 2, 3]) })
    messageHandler!({ data: null })
    expect(portClosed).toBe(1)

    const heard: Message[] = []
    let closed = 0
    t.onClose(() => { closed++ })
    expect(closed).toBe(0) // close waits until queued messages drain to the first onData listener
    t.onData((m) => { heard.push(m) })
    expect(heard).toEqual(['first', new Uint8Array([1, 2, 3])])
    expect(closed).toBe(1)
    expect(started).toBe(0) // already closed after draining queued sentinel, so start() is not called
  })

  it('calls start() on first onData when open and closes/fires onClose even if postMessage(null) throws', () => {
    let started = 0
    let portClosed = 0
    let closeEvents = 0
    const fake: MessagePortLike = {
      postMessage: (msg) => { if (msg === null) throw new Error('port detached') },
      close: () => { portClosed++ },
      start: () => { started++ },
      addEventListener: () => {},
    }
    const t = port(fake)
    t.onClose(() => { closeEvents++ })
    t.onData(() => {})
    expect(started).toBe(1)
    expect(() => t.close()).toThrow('port detached')
    expect(portClosed).toBe(1)
    expect(closeEvents).toBe(1)
    // Subsequent close is a safe no-op, and send after close is a no-op.
    expect(() => t.close()).not.toThrow()
    expect(() => t.send('after')).not.toThrow()
  })
})

describe('socket() transport hardening', () => {
  it('closes cleanly instead of throwing uncaught when ws.send() throws while draining queued messages on open', () => {
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
    let wsClosed = 0
    let sendCalls = 0
    const fakeWs: WebSocketLike & { readyState: number } = {
      readyState: 0, // OPENING
      bufferedAmount: 0,
      binaryType: 'blob',
      send: () => {
        sendCalls++
        if (sendCalls === 2) throw new Error('socket broke on flush')
      },
      close: () => { wsClosed++ },
      addEventListener: ((type: string, listener: (arg?: unknown) => void) => {
        (listeners[type] ??= []).push(listener)
      }) as WebSocketLike['addEventListener'],
    }
    const t = socket(fakeWs)
    let closed = 0
    t.onClose(() => { closed++ })
    t.send('one')
    t.send('two')
    t.send('three')
    expect(t.waiting!()).toBe(11)

    fakeWs.readyState = 1 // OPEN
    expect(() => { for (const fn of listeners.open ?? []) fn() }).not.toThrow()
    expect(sendCalls).toBe(2)
    expect(wsClosed).toBe(1)
    expect(closed).toBe(1)
    expect(t.waiting!()).toBe(0)
  })

  it('decodes cross-realm ArrayBuffer messages and fires onClose even if ws.close() throws', () => {
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {}
    const fakeWs: WebSocketLike = {
      readyState: 1,
      bufferedAmount: 0,
      binaryType: 'blob',
      send: () => {},
      close: () => { throw new Error('close failed') },
      addEventListener: ((type: string, listener: (arg?: unknown) => void) => {
        (listeners[type] ??= []).push(listener)
      }) as WebSocketLike['addEventListener'],
    }
    const t = socket(fakeWs)
    const heard: Message[] = []
    let closed = 0
    t.onData((m) => { heard.push(m) })
    t.onClose(() => { closed++ })

    const foreignBuffer = vm.runInNewContext('new Uint8Array([9, 8, 7]).buffer') as ArrayBuffer
    expect(foreignBuffer instanceof ArrayBuffer).toBe(false)
    for (const fn of listeners.message ?? []) fn({ data: foreignBuffer })
    expect(heard).toEqual([new Uint8Array([9, 8, 7])])

    expect(() => t.close()).toThrow('close failed')
    expect(closed).toBe(1)
    expect(() => t.close()).not.toThrow()
  })
})

describe('stream() and memoryPair() transport hardening', () => {
  it('fires onClose even when duplex.end() throws on close()', () => {
    const duplex: DuplexLike = {
      write: () => {},
      end: () => { throw new Error('end broke') },
      on: () => {},
    }
    const t = stream(duplex)
    let closed = 0
    t.onClose(() => { closed++ })
    expect(() => t.close()).toThrow('end broke')
    expect(closed).toBe(1)
    expect(() => t.close()).not.toThrow()
  })

  it('fires late onClose immediately on memoryPair() after close', async () => {
    const [a, b] = memoryPair()
    a.close()
    let lateA = 0
    a.onClose(() => { lateA++ })
    expect(lateA).toBe(1)
    await new Promise((resolve) => { setImmediate(resolve) })
    let lateB = 0
    b.onClose(() => { lateB++ })
    expect(lateB).toBe(1)
  })
})

describe('a close listener that throws', () => {
  it('keeps no other listener from being called, and what it threw is thrown again by close', () => {
    const [a] = memoryPair()
    const called: string[] = []
    a.onClose(() => { called.push('first'); throw new Error('first threw') })
    a.onClose(() => { called.push('second'); throw new Error('second threw') })
    a.onClose(() => { called.push('third') })
    expect(() => a.close()).toThrow('first threw')
    expect(called).toEqual(['first', 'second', 'third'])
  })

  it('keeps the other end of a memory pair from hearing nothing', async () => {
    const [a, b] = memoryPair()
    let heard = false
    a.onClose(() => { throw new Error('at this end') })
    b.onClose(() => { heard = true })
    expect(() => a.close()).toThrow('at this end')
    await Promise.resolve()
    expect(heard).toBe(true)
  })

  it('keeps a link carried on the transport from missing its close, whoever listened first', () => {
    const [a] = memoryPair()
    a.onClose(() => { throw new Error('not the link') })
    const ended: Ending[] = []
    dial(a).onEnd((ending) => { ended.push(ending) })
    expect(() => a.close()).toThrow('not the link')
    expect(ended).toEqual([{ why: 'closed' }])
  })

  it('keeps a link that is handed a transport after it ended from throwing what closing it threw', () => {
    const thrown: unknown[] = []
    const link = listen(undefined, { thrown: (error) => { thrown.push(error) } })
    link.close()
    const [late] = memoryPair()
    let closed = false
    late.onClose(() => { closed = true; throw new Error('closing it') })
    expect(() => link.carry(late)).not.toThrow()
    expect(closed).toBe(true)
    expect(thrown).toEqual([new Error('closing it')])
  })
})

describe('text that begins with U+FEFF', () => {
  it('arrives with it, over a stream', () => {
    let data: ((chunk: Uint8Array) => void) | undefined
    const written: Uint8Array[] = []
    const duplex: DuplexLike = {
      write: (chunk) => { written.push(chunk) },
      end: () => {},
      on: (event: string, listener: never) => { if (event === 'data') data = listener },
    }
    const t = stream(duplex)
    const heard: Message[] = []
    t.onData((message) => { heard.push(message) })
    t.send('﻿hello')
    data!(written[0]!)
    expect(heard).toEqual(['﻿hello'])
  })

  it('is read by the JSON codec the same as text or as bytes', () => {
    const text = '﻿[1]'
    expect(() => json.decode(text)).toThrow(SyntaxError)
    expect(() => json.decode(new TextEncoder().encode(text))).toThrow(SyntaxError)
  })
})

describe('stream() initialBytes', () => {
  const encodeText = (text: string): Uint8Array => {
    const body = new TextEncoder().encode(text)
    const out = new Uint8Array(5 + body.length)
    out[0] = 0
    new DataView(out.buffer).setUint32(1, body.length)
    out.set(body, 5)
    return out
  }
  const concat = (...chunks: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0))
    let at = 0
    for (const c of chunks) { out.set(c, at); at += c.length }
    return out
  }
  const fakeDuplex = (opts: { writableEnded?: boolean; readableEnded?: boolean; readableAborted?: boolean; destroyed?: boolean; errored?: unknown } = {}) => {
    const listeners: { data?: (chunk: Uint8Array) => void; end?: () => void; close?: () => void } = {}
    let ended = 0
    let destroyed = 0
    const duplex: DuplexLike = {
      ...(opts.writableEnded === undefined ? {} : { writableEnded: opts.writableEnded }),
      ...(opts.readableEnded === undefined ? {} : { readableEnded: opts.readableEnded }),
      ...(opts.readableAborted === undefined ? {} : { readableAborted: opts.readableAborted }),
      ...(opts.destroyed === undefined ? {} : { destroyed: opts.destroyed }),
      ...(opts.errored === undefined ? {} : { errored: opts.errored }),
      write: () => {},
      end: () => { ended++ },
      destroy: () => { destroyed++ },
      on: (event: string, listener: never) => {
        if (event === 'data') listeners.data = listener
        else if (event === 'end') listeners.end = listener
        else if (event === 'close') listeners.close = listener
      },
    }
    return {
      duplex,
      emitData: (chunk: Uint8Array) => listeners.data?.(chunk),
      emitEnd: () => listeners.end?.(),
      emitClose: () => listeners.close?.(),
      counts: () => ({ ended, destroyed }),
    }
  }

  it('rejects non-Uint8Array initialBytes and accepts empty Uint8Array', () => {
    expect(() => stream(fakeDuplex().duplex, { initialBytes: 'not-bytes' as never })).toThrow(TypeError)
    expect(() => stream(fakeDuplex().duplex, { initialBytes: [1, 2, 3] as never })).toThrow(TypeError)
    expect(() => stream(fakeDuplex().duplex, { initialBytes: new Int32Array([1, 2]) as never })).toThrow(TypeError)

    const { duplex, emitData, emitEnd } = fakeDuplex()
    const t = stream(duplex, { initialBytes: new Uint8Array(0) })
    const heard: Message[] = []
    t.onData((m) => { heard.push(m) })
    emitData(encodeText('after-empty'))
    expect(heard).toEqual(['after-empty'])

    // Empty initialBytes does not defer close when duplex ends before onData attaches
    const fEmptyEnd = fakeDuplex()
    const tEmptyEnd = stream(fEmptyEnd.duplex, { initialBytes: new Uint8Array(0) })
    let closedEmpty = 0
    tEmptyEnd.onClose(() => { closedEmpty++ })
    fEmptyEnd.emitEnd()
    expect(closedEmpty).toBe(1)
    void emitEnd
  })

  it('delivers full, multiple, and defensively copied initialBytes strictly ahead of live data (including cross-realm)', async () => {
    const { duplex, emitData } = fakeDuplex()
    const buf = concat(encodeText('first'), encodeText('second'))
    const t = stream(duplex, { initialBytes: buf })
    // Mutating caller's buffer after stream() must not corrupt framing
    buf.fill(0xff)
    // Live data arriving BEFORE onData attaches is queued strictly behind initialBytes
    emitData(encodeText('third'))
    const heard: Message[] = []
    const heardMirror: Message[] = []
    t.onData((m) => { heard.push(m) })
    t.onData((m) => { heardMirror.push(m) })
    // Live data arriving AFTER onData attaches but BEFORE the initialBytes microtask stays strictly behind initialBytes
    emitData(encodeText('fourth'))
    await Promise.resolve()
    emitData(encodeText('fifth'))
    expect(heard).toEqual(['first', 'second', 'third', 'fourth', 'fifth'])
    expect(heardMirror).toEqual(heard)

    // Non-zero byteOffset subarray (mirrors Buffer.subarray(newlineIdx + 1) after pre-link auth handshake)
    const frame = encodeText('after-handshake')
    const padded = concat(new TextEncoder().encode('AUTH_OK\n'), frame, new Uint8Array([0xde, 0xad]))
    const slice = padded.subarray(8, 8 + frame.length)
    expect(slice.byteOffset).toBe(8)
    const tSlice = stream(fakeDuplex().duplex, { initialBytes: slice })
    padded.fill(0x00)
    const sliceHeard: Message[] = []
    tSlice.onData((m) => { sliceHeard.push(m) })
    await Promise.resolve()
    expect(sliceHeard).toEqual(['after-handshake'])

    // Cross-realm Uint8Array works cleanly
    const foreign = vm.runInNewContext('new Uint8Array([0, 0, 0, 0, 2, 111, 107])') as Uint8Array
    expect(foreign instanceof Uint8Array).toBe(false)
    const fHeard: Message[] = []
    stream(fakeDuplex().duplex, { initialBytes: foreign }).onData((m) => { fHeard.push(m) })
    await Promise.resolve()
    expect(fHeard).toEqual(['ok'])

    // Closing mid-initialBytes delivery stops delivering remaining frames
    const { duplex: d2 } = fakeDuplex()
    const t2 = stream(d2, { initialBytes: concat(encodeText('one'), encodeText('two')) })
    const heard2: Message[] = []
    t2.onData((m) => { heard2.push(m); t2.close() })
    await Promise.resolve()
    expect(heard2).toEqual(['one'])

    // Closing BEFORE the initialBytes microtask runs delivers nothing
    const { duplex: d3 } = fakeDuplex()
    const t3 = stream(d3, { initialBytes: encodeText('dropped') })
    const heard3: Message[] = []
    t3.onData((m) => { heard3.push(m) })
    t3.close()
    await Promise.resolve()
    expect(heard3).toEqual([])
  })

  it('reassembles a frame split across initialBytes and subsequent live data (header or body split)', async () => {
    const full = encodeText('hello across boundary')
    for (const splitAt of [1, 3, 5, 10]) {
      const { duplex, emitData } = fakeDuplex()
      const t = stream(duplex, { initialBytes: full.subarray(0, splitAt) })
      const heard: Message[] = []
      t.onData((m) => { heard.push(m) })
      await Promise.resolve()
      expect(heard).toEqual([])
      emitData(full.subarray(splitAt))
      expect(heard).toEqual(['hello across boundary'])
    }
  })

  it('refuses oversized or malformed initialBytes when onData attaches', async () => {
    // Oversized head in initialBytes
    const over = new Uint8Array(5)
    over[0] = 0
    new DataView(over.buffer).setUint32(1, 20)
    const f1 = fakeDuplex()
    const t1 = stream(f1.duplex, { most: 10, initialBytes: over })
    let closed1 = 0
    t1.onClose(() => { closed1++ })
    const heard1: Message[] = []
    t1.onData((m) => { heard1.push(m) })
    await Promise.resolve()
    expect([heard1, closed1, f1.counts().destroyed]).toEqual([[], 1, 1])

    // Invalid kind byte in initialBytes
    const bad = new Uint8Array([9, 0, 0, 0, 1, 65])
    const f2 = fakeDuplex()
    const t2 = stream(f2.duplex, { initialBytes: bad })
    let closed2 = 0
    t2.onClose(() => { closed2++ })
    t2.onData(() => {})
    await Promise.resolve()
    expect([closed2, f2.counts().destroyed]).toEqual([1, 1])
  })

  it('delivers initialBytes before firing onClose on an already-ended or closed-before-onData duplex, including end-to-end link handoff', async () => {
    // 1. readableEnded: true at construction
    const f1 = fakeDuplex({ readableEnded: true })
    const t1 = stream(f1.duplex, { initialBytes: concat(encodeText('a'), encodeText('b')) })
    const events1: string[] = []
    t1.onClose(() => { events1.push('close') })
    t1.onData((m) => { events1.push(`data:${m as string}`) })
    await Promise.resolve()
    expect(events1).toEqual(['data:a', 'data:b', 'close'])

    // 2. destroyed: true with empty initialBytes fires onClose on microtask
    const f2 = fakeDuplex({ destroyed: true })
    const t2 = stream(f2.duplex, { initialBytes: new Uint8Array(0) })
    let closed2 = 0
    t2.onClose(() => { closed2++ })
    expect(closed2).toBe(0)
    await Promise.resolve()
    expect(closed2).toBe(1)

    // 3. 'end' emitted after construction but before onData attaches
    const f3 = fakeDuplex()
    const t3 = stream(f3.duplex, { initialBytes: encodeText('buffered') })
    const events3: string[] = []
    t3.onClose(() => { events3.push('close') })
    f3.emitEnd()
    expect(events3).toEqual([])
    t3.onData((m) => { events3.push(`data:${m as string}`) })
    await Promise.resolve()
    expect(events3).toEqual(['data:buffered', 'close'])

    // 4. End-to-end Link handoff: server hello + frame + goodbye arrived during pre-link handshake and socket already ended
    const handoffBytes = concat(
      encodeText(JSON.stringify([
        { link: 1, session: 'server', taken: 0 },
        { seq: 1, frame: { kind: 'tell', to: 'svc', event: 'from-handshake' } },
        { bye: 'ended' },
      ])),
    )
    const f4 = fakeDuplex({ readableEnded: true })
    const link = dial(stream(f4.duplex, { initialBytes: handoffBytes }))
    const heardFrames: unknown[] = []
    const endings: Ending[] = []
    link.onFrame((frame) => { heardFrames.push(frame) })
    link.onEnd((ending) => { endings.push(ending) })
    await new Promise((resolve) => setImmediate(resolve))
    expect(heardFrames).toEqual([{ kind: 'tell', to: 'svc', event: 'from-handshake' }])
    expect(endings).toEqual([{ why: 'goodbye', bye: 'ended' }])

    // 5. readableAborted and errored duplexes (with non-empty and empty initialBytes)
    for (const opts of [{ readableAborted: true }, { errored: new Error('ECONNRESET') }] as const) {
      const fa = fakeDuplex(opts)
      const ta = stream(fa.duplex, { initialBytes: encodeText('before-rst') })
      const evA: string[] = []
      ta.onClose(() => { evA.push('close') })
      ta.onData((m) => { evA.push(`data:${m as string}`) })
      await Promise.resolve()
      expect(evA).toEqual(['data:before-rst', 'close'])

      const fb = fakeDuplex(opts)
      const tb = stream(fb.duplex, { initialBytes: new Uint8Array(0) })
      let closedB = 0
      tb.onClose(() => { closedB++ })
      await Promise.resolve()
      expect(closedB).toBe(1)
    }

    // 6. Truncated/incomplete frame in initialBytes on an already-ended duplex delivers nothing and closes cleanly
    const truncated = new Uint8Array([0, 0, 0, 0, 10, 65, 66])
    const fTrunc = fakeDuplex({ readableEnded: true })
    const tTrunc = stream(fTrunc.duplex, { initialBytes: truncated })
    const truncEvents: string[] = []
    tTrunc.onClose(() => { truncEvents.push('close') })
    tTrunc.onData((m) => { truncEvents.push(`data:${m as string}`) })
    await Promise.resolve()
    expect(truncEvents).toEqual(['close'])

    // 7. Split frame completed by live data + end arriving synchronously between onData() and the initialBytes microtask
    const splitFull = encodeText('joined-before-end')
    const fRace = fakeDuplex()
    const tRace = stream(fRace.duplex, { initialBytes: splitFull.subarray(0, 4) })
    const raceEvents: string[] = []
    tRace.onClose(() => { raceEvents.push('close') })
    tRace.onData((m) => { raceEvents.push(`data:${m as string}`) })
    fRace.emitData(splitFull.subarray(4))
    fRace.emitEnd()
    await Promise.resolve()
    expect(raceEvents).toEqual(['data:joined-before-end', 'close'])

    // 8. send() skips duplex.write() on an already-destroyed, writableEnded, or errored duplex while initialBytes waits to drain,
    //    but still writes on a half-closed (readableEnded only) duplex
    for (const deadOpts of [{ destroyed: true }, { writableEnded: true }, { errored: new Error('EPIPE') }] as const) {
      let writes = 0
      const fDead = fakeDuplex(deadOpts)
      const origWrite = fDead.duplex.write
      fDead.duplex.write = (chunk: Uint8Array) => { writes++; return origWrite(chunk) }
      const tDead = stream(fDead.duplex, { initialBytes: encodeText('tail') })
      tDead.send('should-be-dropped')
      expect(writes).toBe(0)
      const evDead: string[] = []
      tDead.onClose(() => { evDead.push('close') })
      tDead.onData((m) => { evDead.push(`data:${m as string}`) })
      await Promise.resolve()
      if ('writableEnded' in deadOpts) expect(evDead).toEqual(['data:tail'])
      else expect(evDead).toEqual(['data:tail', 'close'])
    }
    {
      let writes = 0
      const fHalf = fakeDuplex({ readableEnded: true })
      const origWrite = fHalf.duplex.write
      fHalf.duplex.write = (chunk: Uint8Array) => { writes++; return origWrite(chunk) }
      const tHalf = stream(fHalf.duplex, { initialBytes: encodeText('tail') })
      tHalf.send('half-closed-write')
      expect(writes).toBe(1)
    }

    // 9. close() before initialBytes microtask fires cancels delivery, and two onData listeners before microtask each receive initialBytes once
    {
      const fCancel = fakeDuplex()
      const tCancel = stream(fCancel.duplex, { initialBytes: encodeText('dropped-on-close') })
      const heard: Message[] = []
      tCancel.onData((m) => { heard.push(m) })
      tCancel.close()
      await Promise.resolve()
      expect(heard).toEqual([])
    }
    {
      const fTwo = fakeDuplex()
      const tTwo = stream(fTwo.duplex, { initialBytes: encodeText('once-each') })
      const aHeard: Message[] = []
      const bHeard: Message[] = []
      tTwo.onData((m) => { aHeard.push(m) })
      tTwo.onData((m) => { bHeard.push(m) })
      await Promise.resolve()
      expect([aHeard, bHeard]).toEqual([['once-each'], ['once-each']])
    }

    // 10. Throwing onData listener during initialBytes drain on an already-ended duplex still fires onClose and preserves its error
    {
      const tasks: Array<() => void> = []
      const origQueueMicrotask = globalThis.queueMicrotask
      globalThis.queueMicrotask = (fn) => { tasks.push(fn) }
      try {
        const boom = new Error('onData boom')
        const fThrow = fakeDuplex({ readableEnded: true })
        const tThrow = stream(fThrow.duplex, { initialBytes: encodeText('trigger') })
        let closed1 = 0
        let closed2 = 0
        tThrow.onClose(() => { closed1++; throw new Error('onClose boom') })
        tThrow.onClose(() => { closed2++ })
        tThrow.onData(() => { throw boom })
        expect(tasks).toHaveLength(1)
        let caught: unknown
        try { tasks.shift()!() } catch (error) { caught = error }
        expect(caught).toBe(boom)
        expect([closed1, closed2]).toEqual([1, 1])
      } finally {
        globalThis.queueMicrotask = origQueueMicrotask
      }
    }

    // 11. Explicitly paused Node PassThrough stays paused until initialBytes drains, then resumes and delivers initialBytes ahead of live chunks
    {
      const { PassThrough } = await import('node:stream')
      const pt = new PassThrough()
      pt.pause()
      pt.write(encodeText('live-after-pause'))
      const tPaused = stream(pt, { initialBytes: encodeText('pre-read') })
      expect(pt.isPaused()).toBe(true)
      const heard: Message[] = []
      tPaused.onData((m) => { heard.push(m) })
      // Stays paused while draining initialBytes so corrupt/rejected pre-read data never triggers live reads.
      expect(pt.isPaused()).toBe(true)
      await new Promise((resolve) => setImmediate(resolve))
      expect(pt.isPaused()).toBe(false)
      expect(heard).toEqual(['pre-read', 'live-after-pause'])
      tPaused.close()
    }

    // 11b. Explicitly paused Node PassThrough WITHOUT initialBytes resumes immediately on onData
    {
      const { PassThrough } = await import('node:stream')
      const pt = new PassThrough()
      pt.pause()
      pt.write(encodeText('only-live'))
      const tPaused = stream(pt)
      expect(pt.isPaused()).toBe(true)
      const heard: Message[] = []
      tPaused.onData((m) => { heard.push(m) })
      expect(pt.isPaused()).toBe(false)
      await new Promise((resolve) => setImmediate(resolve))
      expect(heard).toEqual(['only-live'])
      tPaused.close()
    }

    // 11c. Split frame starting in initialBytes and finishing in a paused PassThrough reassembles cleanly
    {
      const { PassThrough } = await import('node:stream')
      const full = encodeText('split-across-pause')
      const pt = new PassThrough()
      pt.pause()
      pt.write(full.subarray(3))
      const tPaused = stream(pt, { initialBytes: full.subarray(0, 3) })
      const heard: Message[] = []
      tPaused.onData((m) => { heard.push(m) })
      await new Promise((resolve) => setImmediate(resolve))
      expect(heard).toEqual(['split-across-pause'])
      tPaused.close()
    }

    // 11d. Corrupt initialBytes or close() inside initial onData never calls duplex.resume()
    {
      let resumed = 0
      const fBad = fakeDuplex()
      const tBad = stream({ ...fBad.duplex, resume: () => { resumed++ } }, { initialBytes: new Uint8Array([99, 0, 0, 0, 0]) })
      tBad.onData(() => {})
      await Promise.resolve()
      expect(resumed).toBe(0)

      const fReject = fakeDuplex()
      const tReject = stream({ ...fReject.duplex, resume: () => { resumed++ } }, { initialBytes: encodeText('reject-me') })
      tReject.onData(() => { tReject.close() })
      await Promise.resolve()
      expect(resumed).toBe(0)
    }

    // 12. Does not call resume() on already-ended, aborted, destroyed, or errored duplexes (with or without initialBytes)
    for (const dead of [{ readableEnded: true }, { readableAborted: true }, { destroyed: true }, { errored: new Error('E') }] as const) {
      for (const opts of [{ initialBytes: encodeText('x') }, {}] as const) {
        let resumed = 0
        const f = fakeDuplex(dead)
        const withResume: DuplexLike = { ...f.duplex, resume: () => { resumed++ } }
        const t = stream(withResume, opts)
        t.onData(() => {})
        await Promise.resolve()
        expect(resumed).toBe(0)
      }
    }
  })
})

describe('transport Symbol.dispose (using)', () => {
  it('closes memoryPair, socket, port, stream, scheduledPair, and carried on scope exit, idempotently', async () => {
    // memoryPair
    let closedMem = 0
    {
      using pair0 = memoryPair()[0]
      pair0.onClose(() => { closedMem++ })
      pair0[Symbol.dispose]()
    }
    expect(closedMem).toBe(1)

    // socket
    let wsClosed = 0
    const fakeWs = {
      readyState: 1,
      bufferedAmount: 0,
      binaryType: '',
      send: () => {},
      close: () => { wsClosed++; fakeWs.readyState = 3 },
      addEventListener: () => {},
    }
    let sockClosed = 0
    {
      using sock = socket(fakeWs)
      sock.onClose(() => { sockClosed++ })
    }
    expect([wsClosed, sockClosed]).toEqual([1, 1])

    // port
    let portClosed = 0
    let postedNull = 0
    const fakePort = {
      postMessage: (m: unknown) => { if (m === null) postedNull++ },
      close: () => { portClosed++ },
      addEventListener: () => {},
    }
    {
      using p = port(fakePort as never)
      p.close()
    }
    expect([postedNull, portClosed]).toEqual([1, 1])

    // stream
    let streamEnded = 0
    const fakeDuplex: DuplexLike = {
      write: () => {},
      end: () => { streamEnded++ },
      on: () => {},
    }
    {
      using s = stream(fakeDuplex)
      s[Symbol.dispose]()
    }
    expect(streamEnded).toBe(1)

    // scheduledPair (untracked & tracked) and carried
    await everyOrder((schedule) => {
      let c1 = 0
      let c2 = 0
      let c3 = 0
      {
        using sp = scheduledPair(schedule)[0]
        sp.onClose(() => { c1++ })
      }
      {
        using spt = scheduledPair(schedule, ['x', 'y'], { tracked: true })[0]
        spt.onClose(() => { c2++ })
      }
      {
        using car = carried(schedule, memoryPair())[0]
        car.onClose(() => { c3++ })
      }
      return () => {
        expect([c1, c2, c3]).toEqual([1, 1, 1])
      }
    })

    // carried close / Symbol.dispose is throw-idempotent when underlying real.close() throws,
    // does not double-settle outside() if peer onClose already fired synchronously, and runs all onClose listeners
    await everyOrder((schedule) => {
      let realCloses = 0
      let firstClose = 0
      let secondClose = 0
      const boom = new Error('boom')
      const throwing: import('../src/index.ts').Transport = {
        send: () => {},
        onData: () => {},
        onClose: () => {},
        close: () => { realCloses++; throw boom },
      }
      const [left] = carried(schedule, [throwing, memoryPair()[1]])
      left.onClose(() => { firstClose++; throw new Error('listener boom') })
      left.onClose(() => { secondClose++ })
      let caught: unknown
      try { left[Symbol.dispose]() } catch (error) { caught = error }
      expect(caught).toBe(boom)
      // Second dispose must NOT call real.close() again
      expect(() => left[Symbol.dispose]()).not.toThrow()
      return () => {
        expect([realCloses, firstClose, secondClose]).toEqual([1, 1, 1])
      }
    })

    // Direct schedule spy verifies outside() resolver is invoked strictly once (never double-settled)
    {
      let peerCloseCb: (() => void) | undefined
      let realCloses = 0
      let localClosed = 0
      let outsideCalls = 0
      let outsideSettled = 0
      const syncBoom = new Error('sync boom')
      const spySchedule = {
        later: (_lane: unknown, run: () => void) => { run() },
        outside: () => {
          outsideCalls++
          return () => { outsideSettled++ }
        },
      } as unknown as import('@apackdev/orderings').Schedule
      const peerEnd: import('../src/index.ts').Transport = {
        send: () => {},
        onData: () => {},
        onClose: (cb) => { peerCloseCb = cb },
        close: () => {},
      }
      const syncThrowEnd: import('../src/index.ts').Transport = {
        send: () => {},
        onData: () => {},
        onClose: () => {},
        close: () => {
          realCloses++
          peerCloseCb?.()
          throw syncBoom
        },
      }
      const [left] = carried(spySchedule, [syncThrowEnd, peerEnd])
      left.onClose(() => { localClosed++ })
      let caught: unknown
      try { left[Symbol.dispose]() } catch (error) { caught = error }
      expect(caught).toBe(syncBoom)
      expect(() => left[Symbol.dispose]()).not.toThrow()
      expect([realCloses, localClosed, outsideCalls, outsideSettled]).toEqual([1, 1, 1, 1])
    }
  })
})

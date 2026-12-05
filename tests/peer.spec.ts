// Peer hold bounds, stall recovery, caughtUp ordering and error isolation, and join invariants.
import { describe, expect, it } from 'vitest'
import { everyOrder } from '@apackdev/orderings'
import { dial, join, listen, memoryPair, type Ending, type Failure, type HoldStall, type Outcome, type Peer, type Traffic } from '../src/index.ts'
import { asking, desk, memoryEnds, model, scheduledPair, trackedJoin, trackedLink, watching } from '../src/testing/index.ts'

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

describe('peer hold bounds and stall recovery', () => {
  it('validates JoinOptions.bound and does not consume the link on RangeError', () => {
    const [left] = memoryPair()
    const a = dial(left)
    const p = desk().port
    for (const bad of [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => join(a, p, { bound: { frames: bad } })).toThrow(RangeError)
      expect(() => join(a, p, { bound: { size: bad } })).toThrow(RangeError)
    }
    // Valid join still succeeds after rejected attempts, and joining a second time throws TypeError.
    expect(() => join(a, p, { bound: { frames: Number.POSITIVE_INFINITY, size: Number.POSITIVE_INFINITY } })).not.toThrow()
    expect(() => join(a, p)).toThrow(TypeError)
  })

  it('ends only the stalled view(s) blocking the oldest round, keeps healthy views and asks alive, and emits payload-free HoldStall', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const endedA: Ending[] = []
    const endedB: Ending[] = []
    a.onEnd((e) => { endedA.push(e) })
    b.onEnd((e) => { endedB.push(e) })

    const order: string[] = []
    const client = desk({ tell: (_, event) => { order.push(`tell:${String(event)}`) } })
    const toBackend = join(a, client.port)

    const stalls: HoldStall[] = []
    let healthyStops = 0
    let stalledStops = 0
    let healthyShown: ((u: unknown) => void) | undefined
    const toWindow = join(b, desk({
      ask: (asked) => { asked.ended({ ok: true, value: `ans:${String(asked.args)}` }) },
      follow: (viewed) => {
        if (viewed.view === 'stalled') {
          return { stop: () => { stalledStops++ }, caughtUp: () => { /* never calls back */ } }
        }
        healthyShown = viewed.shown
        return { stop: () => { healthyStops++ }, caughtUp: (then) => { then() } }
      },
    }).port, {
      bound: { frames: 3 },
      onStall: (stall) => { stalls.push(stall) },
    })

    const stalledView = toBackend.follow('f', 'stalled', { secret: 'do-not-leak' }, () => {}, (failure) => {
      order.push(`over:${failure.kind}:${failure.message}`)
    })
    const healthyView = watching(toBackend, 'f', 'healthy', {})
    await turn()

    // 3 frames fit within the hold bound without stalling anything.
    toWindow.tell('x', 'secret-1', { cause: 'secret-cause' })
    toWindow.tell('x', 'secret-2')
    toWindow.tell('x', 'secret-3')
    await turn()
    expect(stalls).toEqual([])
    expect(order).toEqual([])

    // 4th frame crosses bound.frames = 3: stalled view is ended `over` strictly ahead of held frames.
    toWindow.tell('x', 'secret-4')
    await turn()

    expect(stalledStops).toBe(1)
    expect(healthyStops).toBe(0)
    expect(endedA).toEqual([])
    expect(endedB).toEqual([])
    expect(order).toEqual([
      'over:failed:The view stalled',
      'tell:secret-1',
      'tell:secret-2',
      'tell:secret-3',
      'tell:secret-4',
    ])

    // HoldStall is strictly payload-free (no event payloads, args, or causes).
    expect(stalls).toHaveLength(1)
    expect(stalls[0]!.views).toEqual([1])
    expect(stalls[0]!.held.frames).toBe(4)
    expect(stalls[0]!.held.size).toBeGreaterThan(0)
    expect(stalls[0]!.rounds).toBe(4)
    expect(stalls[0]!.bound.frames).toBe(3)
    expect(Object.keys(stalls[0]!).sort()).toEqual(['bound', 'held', 'rounds', 'views'])
    expect(JSON.stringify(stalls[0])).not.toContain('secret')

    // Healthy view and asks continue working normally on the same session.
    healthyShown!('still-alive')
    const res = asking(toBackend, 'f', 'ping', 'ok')
    await turn()
    expect(healthyView.shown).toEqual(['still-alive'])
    expect(healthyView.over).toEqual([])
    expect(res.ended).toEqual([{ ok: true, value: 'ans:ok' }])
    stalledView.stop()
    healthyView.stop()
  })

  it('enforces bound.size and cascades across multiple rounds when later views also stall', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const order: string[] = []
    const toBackend = join(a, desk({ tell: (_, event) => { order.push(`tell:${String(event).slice(0, 4)}`) } }).port)

    const stalls: HoldStall[] = []
    const toWindow = join(b, desk({
      follow: (viewed) => {
        if (viewed.view === 'sync') return { caughtUp: (then) => { then() } }
        return { caughtUp: () => { /* stalls */ } }
      },
    }).port, {
      bound: { size: 120 },
      onStall: (stall) => { stalls.push(stall) },
    })

    // A synchronous caughtUp view never triggers onStall even for a frame larger than bound.size.
    const syncView = watching(toBackend, 'f', 'sync', {})
    await turn()
    toWindow.tell('x', 'sync'.padEnd(200, '.'))
    await turn()
    expect(stalls).toEqual([])
    expect(order).toEqual(['tell:sync'])
    syncView.stop()
    await turn()

    // View 2 stalls on round 1 (small frame), then view 3 joins and stalls on round 2 (large frame > 120 bytes).
    // Exceeding bound.size must fail view 2 (releasing round 1), see round 2 is still > 120 bytes, and fail view 3.
    order.length = 0
    toBackend.follow('f', 'v2', {}, () => {}, (f) => { order.push(`over2:${f.message}`) })
    await turn()
    toWindow.tell('x', 'r1__')
    await turn()
    expect(order).toEqual([])

    toBackend.follow('f', 'v3', {}, () => {}, (f) => { order.push(`over3:${f.message}`) })
    await turn()
    toWindow.tell('x', 'r2__'.padEnd(150, '.'))
    await turn()

    expect(order).toEqual([
      'over2:The view stalled',
      'tell:r1__',
      'over3:The view stalled',
      'tell:r2__',
    ])
    expect(stalls.map((s) => s.views)).toEqual([[2], [3]])
  })

  it('isolates errors thrown by onStall or stalled view stop() during recovery', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const received = desk()
    const toBackend = join(a, received.port)
    const reported: unknown[] = []

    const toWindow = join(b, desk({
      follow: () => ({
        stop: () => { throw new Error('stop broke') },
        caughtUp: () => { /* stalls */ },
      }),
    }).port, {
      bound: { frames: 1 },
      onStall: () => { throw new Error('onStall broke') },
      thrown: (error) => { reported.push(error) },
    })

    const v = watching(toBackend, 'f', 'stalled', {})
    await turn()
    toWindow.tell('x', 'one')
    toWindow.tell('x', 'two')
    await turn()

    expect(v.over).toEqual([{ kind: 'failed', message: 'The view stalled' }])
    expect(received.told.map((t) => t.event)).toEqual(['one', 'two'])
    expect(reported).toEqual([new Error('stop broke'), new Error('onStall broke')])
  })
})

describe('caughtUp ordering, error isolation, and hold semantics', () => {
  it('sends over strictly before held frames when caughtUp calls then() synchronously and then throws', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const order: string[] = []
    const toBackend = join(a, desk({ tell: (_, event) => { order.push(`tell:${String(event)}`) } }).port)
    const reported: unknown[] = []
    const toWindow = join(b, desk({
      follow: () => ({
        caughtUp: (then) => {
          then()
          throw new Error('threw after then')
        },
      }),
    }).port, { thrown: (error) => { reported.push(error) } })

    toBackend.follow('f', 'v', {}, () => {}, (failure) => { order.push(`over:${failure.kind}`) })
    await turn()

    // With JoinOptions.thrown provided, tell() routes caughtUp throws to thrown instead of propagating synchronously.
    expect(() => toWindow.tell('x', 'held')).not.toThrow()
    await turn()
    expect(order).toEqual(['over:failed', 'tell:held'])
    expect(reported).toEqual([new Error('threw after then')])
  })

  it('does not falsely fail mine.ask or leak handles when an unrelated view throws in caughtUp', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const reported: unknown[] = []

    const toBackend = join(a, desk({
      follow: () => ({ caughtUp: () => { throw new Error('client view broke') } }),
    }).port, { thrown: (error) => { reported.push(error) } })

    const backendDesk = desk({
      ask: (asked) => {
        // Synchronously emit progress while a broken view is active on the backend.
        asked.heard('p1')
      },
      follow: () => ({ caughtUp: () => { throw new Error('backend view broke') } }),
    })
    const toWindow = join(b, backendDesk.port, { thrown: (error) => { reported.push(error) } })

    // Follow a broken view on both sides.
    const backendView = watching(toBackend, 'f', 'bv', {})
    const clientView = watching(toWindow, 'f', 'cv', {})
    await turn()

    // 1. Outgoing ask from client while client's own view throws in caughtUp must still return its leave handle.
    const outcomes: Outcome[] = []
    const progress: unknown[] = []
    const leave = toBackend.ask('x', 'WORK', 'arg', (u) => { progress.push(u) }, (o) => { outcomes.push(o) })
    expect(typeof leave).toBe('function')
    await turn()

    // Backend's mine.ask succeeded (not failed with 'It could not be taken'), and progress arrived after backendView over.
    expect(outcomes).toEqual([])
    expect(progress).toEqual(['p1'])
    expect(backendView.over).toEqual([{ kind: 'failed', message: 'It could not be taken' }])
    expect(clientView.over).toEqual([{ kind: 'failed', message: 'It could not be taken' }])
    expect(reported).toEqual([new Error('client view broke'), new Error('backend view broke')])

    // Leaving cancels the live backend ask cleanly (proving `gone` was NOT lost when caughtUp threw).
    leave()
    await turn()
    expect(backendDesk.asks[0]!.left).toBe(1)
  })

  it('does not retroactively drop valid held progress when a later answer for the same ask is unsendable', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const releaseViews: Array<() => void> = []

    const toBackend = join(a, desk().port)
    join(b, desk({
      ask: (asked) => {
        asked.heard('valid-progress')
        asked.ended({ ok: true, value: { bad: 1n } })
      },
      follow: () => ({ caughtUp: (then) => { releaseViews.push(then) } }),
    }).port)

    const view = watching(toBackend, 'f', 'v', {})
    await turn()
    const ask = asking(toBackend, 'x', 'DO', {})
    await turn()
    expect(ask.heard).toEqual([])
    expect(ask.ended).toEqual([])

    // Once the view catches up, both the valid earlier progress and the unsendable failure answer arrive in order.
    for (const release of releaseViews) release()
    await turn()
    expect(ask.heard).toEqual(['valid-progress'])
    expect(ask.ended).toEqual([{ ok: false, failure: { kind: 'failed', message: 'A value could not be sent' } }])
    view.stop()
  })

  it('handles joining an already-ended link cleanly', () => {
    const [left] = memoryPair()
    const a = dial(left)
    a.close()
    const remote = join(a, desk().port)
    expect(() => remote.tell('x', 'ignored')).not.toThrow()
    const outcomes: Outcome[] = []
    const leave = remote.ask('x', 'A', {}, () => {}, (o) => { outcomes.push(o) })
    expect(outcomes).toEqual([{ ok: false, failure: { kind: 'disconnected', message: 'The link closed' } }])
    expect(() => leave()).not.toThrow()
    const overs: unknown[] = []
    const f = remote.follow('f', 'v', {}, () => {}, (failure) => { overs.push(failure) })
    expect(overs).toEqual([{ kind: 'disconnected', message: 'The link closed' }])
    expect(() => f.stop()).not.toThrow()
  })

  it('accepts Partial<Size> in link Options.bound and drains thousands of held frames in FIFO order', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { bound: { kept: { frames: 512 }, waiting: { frames: 8192 } } })
    const b = listen(right, { bound: { kept: { size: 4 * 1024 * 1024 }, waiting: { size: 16 * 1024 * 1024 } } })

    const received: number[] = []
    const toBackend = join(a, desk({ tell: (_, event) => { received.push(event as number) } }).port)
    const callbacks: Array<() => void> = []
    const toWindow = join(b, desk({
      follow: () => ({ caughtUp: (then) => { callbacks.push(then) } }),
    }).port, { bound: { frames: 4000 } })

    const view = watching(toBackend, 'f', 'v', {})
    await turn()

    const total = 2500
    for (let i = 0; i < total; i++) toWindow.tell('x', i)
    expect(received).toEqual([])
    expect(callbacks).toHaveLength(total)

    // Drain in reverse/interleaved order to exercise round head compaction and queue draining.
    for (let i = callbacks.length - 1; i >= 0; i--) callbacks[i]!()
    await turn()

    expect(received).toHaveLength(total)
    expect(received[0]).toBe(0)
    expect(received[total - 1]).toBe(total - 1)
    for (let i = 0; i < total; i++) expect(received[i]).toBe(i)
    view.stop()
  })

  it('round-trips origin alongside cause across tell, ask/progress/answer, follow/shown/over, chunked frames, and hold', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { part: 64 })
    const b = listen(right, { part: 64 })
    const trafficA: Traffic[] = []
    const trafficB: Traffic[] = []
    a.onTraffic((t) => { trafficA.push(t) })
    b.onTraffic((t) => { trafficB.push(t) })

    const gotTell: unknown[] = []
    const gotAsk: unknown[] = []
    const gotFollow: unknown[] = []
    const releaseViews: Array<() => void> = []

    const toBackend = join(a, desk().port)
    const backendDesk = desk({
      tell: (_to, _event, how) => { gotTell.push(how) },
      ask: (asked) => {
        gotAsk.push({ ...(asked.cause === undefined ? {} : { cause: asked.cause }), ...(asked.origin === undefined ? {} : { origin: asked.origin }) })
        asked.heard('p1', { cause: 'c-prog', origin: { from: 'be-1', step: 10, opId: 2, ref: 'svc' } })
        asked.ended({ ok: true, value: 'done' }, { origin: { from: 'be-1', step: 11, opId: 2, ref: 'svc' } })
      },
      follow: (viewed) => {
        gotFollow.push({ ...(viewed.cause === undefined ? {} : { cause: viewed.cause }), ...(viewed.origin === undefined ? {} : { origin: viewed.origin }) })
        if (viewed.view === 'missing') {
          viewed.over({ kind: 'gone', message: 'no view' }, { cause: 'c-over', origin: { from: 'be-1', step: 13, opId: 4, ref: 'svc' } })
          return
        }
        viewed.shown('v1', { origin: { from: 'be-1', step: 12, opId: 3, ref: 'svc' } })
        return { caughtUp: (then) => { releaseViews.push(then) } }
      },
    })
    join(b, backendDesk.port)

    const shownHow: unknown[] = []
    const overHow: unknown[] = []
    const view = toBackend.follow(
      'f',
      'v',
      {},
      (_u, how) => { shownHow.push(how) },
      () => {},
      { origin: { from: 'win-1', step: 1, opId: 1, ref: 'panel' } },
    )
    toBackend.follow(
      'f',
      'missing',
      {},
      () => {},
      (_failure, how) => { overHow.push(how) },
      { origin: { from: 'win-1', step: 5, opId: 5, ref: 'panel' } },
    )
    // Whole frame with both cause and origin, plus chunked frame (> 64 bytes) with origin.
    toBackend.tell('svc', { type: 'PING' }, { cause: 'traceparent', origin: { from: 'win-1', step: 2, ref: 'panel' } })
    toBackend.tell('svc', { type: 'BIG', pad: 'x'.repeat(200) }, { origin: { from: 'win-1', step: 3, ref: 'panel' } })

    const progHow: unknown[] = []
    const endHow: unknown[] = []
    toBackend.ask(
      'svc',
      'DO',
      {},
      (_u, how) => { progHow.push(how) },
      (_o, how) => { endHow.push(how) },
      { cause: 'ask-cause', origin: { from: 'win-1', step: 4, opId: 9, ref: 'panel' } },
    )
    await turn()
    for (const release of releaseViews) release()
    await turn()

    expect(gotFollow).toEqual([
      { origin: { from: 'win-1', step: 1, opId: 1, ref: 'panel' } },
      { origin: { from: 'win-1', step: 5, opId: 5, ref: 'panel' } },
    ])
    expect(gotTell).toEqual([
      { cause: 'traceparent', origin: { from: 'win-1', step: 2, ref: 'panel' } },
      { origin: { from: 'win-1', step: 3, ref: 'panel' } },
    ])
    expect(gotAsk).toEqual([{ cause: 'ask-cause', origin: { from: 'win-1', step: 4, opId: 9, ref: 'panel' } }])
    expect(backendDesk.told.map((t) => t.origin)).toEqual([
      { from: 'win-1', step: 2, ref: 'panel' },
      { from: 'win-1', step: 3, ref: 'panel' },
    ])
    expect(backendDesk.asks.map((x) => x.origin)).toEqual([{ from: 'win-1', step: 4, opId: 9, ref: 'panel' }])
    expect(backendDesk.views.map((v) => v.origin)).toEqual([
      { from: 'win-1', step: 1, opId: 1, ref: 'panel' },
      { from: 'win-1', step: 5, opId: 5, ref: 'panel' },
    ])
    expect(shownHow).toEqual([{ origin: { from: 'be-1', step: 12, opId: 3, ref: 'svc' } }])
    expect(overHow).toEqual([{ cause: 'c-over', origin: { from: 'be-1', step: 13, opId: 4, ref: 'svc' } }])
    expect(progHow).toEqual([{ cause: 'c-prog', origin: { from: 'be-1', step: 10, opId: 2, ref: 'svc' } }])
    expect(endHow).toEqual([{ origin: { from: 'be-1', step: 11, opId: 2, ref: 'svc' } }])
    // Exact non-private Traffic assertions on both ends (including chunked BIG tell and size accounting for origin).
    // With `part: 64`, follow #2 (`missing`) splits across seqs 2-3, so tell #1 is seq 4 and chunked BIG tell starts at seq 5.
    const expectedOutA: Traffic[] = [
      { direction: 'out', seq: 1, kind: 'follow', id: 1, name: 'v', size: expect.any(Number), origin: { from: 'win-1', step: 1, opId: 1, ref: 'panel' } },
      { direction: 'out', seq: 2, kind: 'follow', id: 2, name: 'missing', size: expect.any(Number), origin: { from: 'win-1', step: 5, opId: 5, ref: 'panel' } },
      { direction: 'out', seq: 4, kind: 'tell', name: 'svc', size: expect.any(Number), cause: 'traceparent', origin: { from: 'win-1', step: 2, ref: 'panel' } },
      { direction: 'out', seq: 5, kind: 'tell', name: 'svc', size: expect.any(Number), origin: { from: 'win-1', step: 3, ref: 'panel' } },
      { direction: 'out', seq: expect.any(Number), kind: 'ask', id: 1, name: 'DO', size: expect.any(Number), cause: 'ask-cause', origin: { from: 'win-1', step: 4, opId: 9, ref: 'panel' } },
    ]
    const expectedInA: Traffic[] = [
      { direction: 'in', seq: 1, kind: 'shown', id: 1, size: expect.any(Number), origin: { from: 'be-1', step: 12, opId: 3, ref: 'svc' } },
      { direction: 'in', seq: 2, kind: 'over', id: 2, size: expect.any(Number), cause: 'c-over', origin: { from: 'be-1', step: 13, opId: 4, ref: 'svc' } },
      { direction: 'in', seq: 4, kind: 'progress', id: 1, size: expect.any(Number), cause: 'c-prog', origin: { from: 'be-1', step: 10, opId: 2, ref: 'svc' } },
      { direction: 'in', seq: 5, kind: 'answer', id: 1, size: expect.any(Number), origin: { from: 'be-1', step: 11, opId: 2, ref: 'svc' } },
    ]
    expect(trafficA.filter((t) => t.direction === 'out')).toEqual(expectedOutA)
    expect(trafficB.filter((t) => t.direction === 'in')).toEqual(expectedOutA.map((t) => ({ ...t, direction: 'in' })))
    expect(trafficA.filter((t) => t.direction === 'in')).toEqual(expectedInA)
    expect(trafficB.filter((t) => t.direction === 'out')).toEqual(expectedInA.map((t) => ({ ...t, direction: 'out' })))
    // The chunked BIG tell (seq 5) spanned multiple parts, so the subsequent ask took seq > 6.
    const askOut = trafficA.find((t) => t.direction === 'out' && !('private' in t) && t.kind === 'ask')!
    expect(askOut.seq).toBeGreaterThan(6)
    // Traffic.size includes encoded origin bytes.
    const plainTell = trafficA.find((t) => t.direction === 'out' && t.seq === 4)!
    toBackend.tell('svc', { type: 'PING' }, { cause: 'traceparent' })
    await turn()
    const withoutOrigin = trafficA.filter((t) => t.direction === 'out').at(-1)!
    expect(plainTell.size).toBeGreaterThan(withoutOrigin.size)
    view.stop()
  })

  it('preserves private on inbound Link.onFrame and join() callbacks (whole and chunked) while keeping Traffic redacted', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { part: 64 })
    const b = listen(right, { part: 64 })
    const rawOnB: Array<{ kind: string; cause?: string; origin?: unknown; isPrivate?: boolean }> = []
    b.onFrame((frame, cause, origin, isPrivate) => {
      rawOnB.push({ kind: frame.kind, ...(cause === undefined ? {} : { cause }), ...(origin === undefined ? {} : { origin }), ...(isPrivate === undefined ? {} : { isPrivate }) })
    })
    const trafficA: Traffic[] = []
    const trafficB: Traffic[] = []
    a.onTraffic((t) => { trafficA.push(t) })
    b.onTraffic((t) => { trafficB.push(t) })

    const tellHows: Array<unknown> = []
    const backend = desk({
      tell: (_to, _event, how) => { tellHows.push(how) },
      ask: (asked) => {
        asked.heard('step', { cause: 'p-cause', private: true })
        asked.ended({ ok: true, value: 'secret' }, { origin: { from: 'be', step: 2 }, private: true })
      },
      follow: (viewed) => {
        viewed.shown('secret-view', { private: true })
        viewed.over({ kind: 'done', message: 'ok' }, { cause: 'over-c', origin: { from: 'be', step: 3 }, private: true })
      },
    })
    join(b, backend.port)
    const toBackend = join(a, desk().port)

    const progHow: unknown[] = []
    const endHow: unknown[] = []
    const shownHow: unknown[] = []
    const overHow: unknown[] = []

    toBackend.tell('svc', { secret: true }, { cause: 'c1', origin: { from: 'fe', step: 1 }, private: true })
    toBackend.tell('svc', { big: 'x'.repeat(160) }, { private: true })
    toBackend.tell('svc', { plain: true })
    toBackend.ask('svc', 'SECRET', {}, (_, how) => { progHow.push(how) }, (_, how) => { endHow.push(how) }, { private: true })
    toBackend.follow('f', 'v', {}, (_, how) => { shownHow.push(how) }, (_, how) => { overHow.push(how) }, { cause: 'f-c', private: true })
    await turn()
    await turn()

    // Non-private frame delivers undefined for isPrivate; private frames (whole & chunked) deliver true
    expect(rawOnB).toEqual([
      { kind: 'tell', cause: 'c1', origin: { from: 'fe', step: 1 }, isPrivate: true },
      { kind: 'tell', isPrivate: true },
      { kind: 'tell' },
      { kind: 'ask', isPrivate: true },
      { kind: 'follow', cause: 'f-c', isPrivate: true },
    ])
    expect(backend.told).toEqual([
      { to: 'svc', event: { secret: true }, cause: 'c1', origin: { from: 'fe', step: 1 }, private: true },
      { to: 'svc', event: { big: 'x'.repeat(160) }, private: true },
      { to: 'svc', event: { plain: true } },
    ])
    // Plain non-private tell delivers `undefined` (not `{}`) for `how`, and private-only omits undefined keys
    expect(tellHows).toEqual([
      { cause: 'c1', origin: { from: 'fe', step: 1 }, private: true },
      { private: true },
      undefined,
    ])
    expect(Object.keys(tellHows[1] as object)).toEqual(['private'])
    expect(backend.asks[0]!.private).toBe(true)
    expect(backend.views[0]!.private).toBe(true)
    expect(progHow).toEqual([{ cause: 'p-cause', private: true }])
    expect(endHow).toEqual([{ origin: { from: 'be', step: 2 }, private: true }])
    expect(shownHow).toEqual([{ private: true }])
    expect(overHow).toEqual([{ cause: 'over-c', origin: { from: 'be', step: 3 }, private: true }])

    // Tap remains redacted for every private frame on both ends
    const privateOut = trafficA.filter((t) => t.direction === 'out' && 'private' in t)
    const privateIn = trafficB.filter((t) => t.direction === 'in' && 'private' in t)
    expect(privateOut).toHaveLength(4)
    expect(privateIn).toHaveLength(4)
  })

  it('forwards Sending metadata on Port.ask cancel (left) and Following.stop (unfollow), unheld and held, with synchronous pre-validation', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const backend = desk()
    join(b, backend.port)
    const sentOut: Traffic[] = []
    a.onTraffic((t) => { if (t.direction === 'out') sentOut.push(t) })
    const releases: Array<() => void> = []
    const toBackend = join(a, desk({ follow: () => ({ caughtUp: (then) => { releases.push(then) } }) }).port)

    // 1. Direct (unheld) cancel(how) and stop(how)
    const ask1 = asking(toBackend, 'svc', 'WAIT', 1)
    const view1 = watching(toBackend, 'f', 'v1', {})
    await turn()
    expect(backend.asks).toHaveLength(1)
    expect(backend.views).toHaveLength(1)

    // Invalid/oversized Sending on cancel/stop throws synchronously and leaves the ask/follow intact!
    expect(() => ask1.leave({ cause: 'x'.repeat(1025) })).toThrow(RangeError)
    expect(() => ask1.leave({ origin: { from: '' } })).toThrow(TypeError)
    expect(() => ask1.leave({ private: 'yes' as never })).toThrow(TypeError)
    expect(() => view1.stop({ cause: 'x'.repeat(1025) })).toThrow(RangeError)
    expect(() => view1.stop({ origin: { from: '' } })).toThrow(TypeError)
    expect(() => view1.stop({ private: 1 as never })).toThrow(TypeError)
    expect(() => toBackend.tell('svc', 'x', { private: 1 as never })).toThrow(TypeError)
    await turn()
    expect(backend.asks[0]!.left).toBe(0)
    expect(backend.views[0]!.stopped).toBe(0)

    // Valid cancel(how) and stop(how) carry cause, origin, and private end-to-end
    const leftMeta = { cause: 'user-cancelled', origin: { from: 'win-1', step: 7, opId: 3, ref: 'dlg' }, private: true as const }
    const stopMeta = { cause: 'unmounted', origin: { from: 'win-1', step: 8, ref: 'pane' }, private: true as const }
    ask1.leave(leftMeta)
    view1.stop(stopMeta)
    // Subsequent calls after already cancelled/stopped are safe no-ops (even with invalid metadata)
    expect(() => ask1.leave({ cause: 'x'.repeat(2000) })).not.toThrow()
    expect(() => view1.stop({ cause: 'x'.repeat(2000) })).not.toThrow()
    await turn()
    expect(backend.asks[0]!.left).toBe(1)
    expect(backend.asks[0]!.leftHow).toEqual(leftMeta)
    expect(backend.views[0]!.stopped).toBe(1)
    expect(backend.views[0]!.stoppedHow).toEqual(stopMeta)

    // 2. Held behind a local view's caughtUp: cancel(how) and stop(how) validate immediately and release in order
    b.send({ kind: 'follow', id: 1, feature: 'local', view: 'hold', args: {} })
    await turn()
    const ask2 = asking(toBackend, 'svc', 'WAIT2', 2)
    const view2 = watching(toBackend, 'f', 'v2', {})
    for (const done of releases.splice(0)) done()
    await turn()
    expect(backend.asks).toHaveLength(2)
    expect(backend.views).toHaveLength(2)
    const heldLeft = { cause: 'held-cancel', origin: { from: 'win-1', step: 9 } }
    const heldStop = { cause: 'held-stop', origin: { from: 'win-1', step: 10 } }
    ask2.leave(heldLeft)
    view2.stop(heldStop)
    // Nothing reached backend yet while held
    await turn()
    expect(backend.asks[1]!.left).toBe(0)
    expect(backend.views[1]!.stopped).toBe(0)
    // Release both held rounds
    for (const done of releases.splice(0)) done()
    await turn()
    expect(backend.asks[1]!.left).toBe(1)
    expect(backend.asks[1]!.leftHow).toEqual(heldLeft)
    expect(backend.views[1]!.stopped).toBe(1)
    expect(backend.views[1]!.stoppedHow).toEqual(heldStop)
    // Verify duplicate cancel/stop emitted no extra frames (4 total: 2 private + 2 held public)
    expect(sentOut.filter((t) => 'private' in t)).toHaveLength(2)
    expect(sentOut.filter((t) => !('private' in t) && (t.kind === 'left' || t.kind === 'unfollow'))).toHaveLength(2)
  })

  it('delivers left/unfollow how even when halt arrives re-entrantly before mine.ask/mine.follow returns', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const receivedLeftHow: unknown[] = []
    const receivedStopHow: unknown[] = []
    let bAskCount = 0
    let bFollowCount = 0
    // Trigger re-entrant left/unfollow synchronously inside mine.ask/mine.follow using a custom sync link
    const syncFrames: Array<(frame: import('../src/index.ts').Frame, cause?: string, origin?: import('../src/index.ts').Origin, isPrivate?: true) => void> = []
    const fakeLink: import('../src/index.ts').Link = {
      send: () => {},
      prepare: (frame) => ({ prepared: frame.kind, size: 1 } as import('../src/index.ts').Prepared),
      onFrame: (h) => { syncFrames.push(h); return () => {} },
      onTraffic: () => () => {},
      onEnd: () => () => {},
      close: () => {},
      [Symbol.dispose]: () => {},
      drain: () => Promise.resolve(true),
      kept: () => 0,
      waiting: () => 0,
      awaiting: () => () => {},
    }
    join(fakeLink, {
      tell: () => {},
      ask: () => {
        bAskCount++
        // Re-entrantly deliver `left` before returning cancel handle
        for (const h of syncFrames) h({ kind: 'left', id: 1 }, 'early-left', { from: 'peer', step: 1 }, true)
        return (how) => { receivedLeftHow.push(how) }
      },
      follow: () => {
        bFollowCount++
        // Re-entrantly deliver `unfollow` before returning Following
        for (const h of syncFrames) h({ kind: 'unfollow', id: 1 }, 'early-stop', { from: 'peer', step: 2 }, true)
        return { stop: (how) => { receivedStopHow.push(how) } }
      },
    })
    for (const h of syncFrames) h({ kind: 'ask', id: 1, to: 'x', name: 'A', args: {} })
    for (const h of syncFrames) h({ kind: 'follow', id: 1, feature: 'f', view: 'v', args: {} })
    expect([bAskCount, bFollowCount]).toEqual([1, 1])
    expect(receivedLeftHow).toEqual([{ cause: 'early-left', origin: { from: 'peer', step: 1 }, private: true }])
    expect(receivedStopHow).toEqual([{ cause: 'early-stop', origin: { from: 'peer', step: 2 }, private: true }])
    a.close()
    b.close()
  })

  it('forwards cancel(how) and stop(how) through trackedJoin (including caughtUp views)', async () => {
    await everyOrder((schedule) => {
      const resA = schedule.resource('a')
      const resB = schedule.resource('b')
      const [left, right] = scheduledPair(schedule, ['a', 'b'], { tracked: true, resources: [resA, resB] })
      const backend = desk({ follow: () => ({ caughtUp: (then) => { then() } }) })
      const a = dial(left)
      const b = listen(right)
      trackedJoin(b, backend.port, schedule, resB)
      const toB = trackedJoin(a, desk().port, schedule, resA)
      const leftHow = { cause: 'tj-left', origin: { from: 'a', step: 1 }, private: true as const }
      const stopHow = { cause: 'tj-stop', origin: { from: 'a', step: 2 }, private: true as const }
      const cancel = toB.ask('svc', 'Q', {}, () => {}, () => {})
      const sub = toB.follow('f', 'v', {}, () => {}, () => {})
      schedule.does('a',
        ['cancel', () => { cancel(leftHow) }],
        ['stop', () => { sub.stop(stopHow) }],
      )
      return () => {
        expect(backend.asks[0]!.left).toBe(1)
        expect(backend.asks[0]!.leftHow).toEqual(leftHow)
        expect(backend.views[0]!.stopped).toBe(1)
        expect(backend.views[0]!.stoppedHow).toEqual(stopHow)
      }
    })
  })

  it('accepts { private: false } as non-private, ignores prototype-inherited private, and preserves 0-arg halt calls', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const rawFlags: Array<boolean | undefined> = []
    b.onFrame((_frame, _cause, _origin, isPrivate) => { rawFlags.push(isPrivate) })
    const toldHows: Array<import('../src/index.ts').Sending | undefined> = []
    const haltArgCounts: number[] = []
    join(b, {
      tell: (_to, _event, how) => { toldHows.push(how) },
      ask: () => (...args: unknown[]) => { haltArgCounts.push(args.length) },
      follow: () => ({ stop: (...args: unknown[]) => { haltArgCounts.push(args.length) } }),
    })
    const toB = join(a, desk().port)

    // Explicit { private: false } is accepted and delivered without private
    toB.tell('svc', 'explicit-false', { cause: 'c1', private: false })
    // Prototype-inherited private: true is ignored (Object.hasOwn semantics)
    const inherited = Object.create({ private: true }) as import('../src/index.ts').Sending
    toB.tell('svc', 'inherited-private', inherited)

    // Bare cancel / bare stop invoke gone() / following.stop() with 0 arguments
    const cancel = toB.ask('svc', 'Q', {}, () => {}, () => {})
    const sub = toB.follow('f', 'v', {}, () => {}, () => {})
    await new Promise((resolve) => setImmediate(resolve))
    cancel()
    sub.stop()
    await new Promise((resolve) => setImmediate(resolve))

    expect(toldHows).toEqual([{ cause: 'c1' }, undefined])
    expect(rawFlags.every((flag) => flag === undefined)).toBe(true)
    expect(haltArgCounts).toEqual([0, 0])

    // Also verify model() parity with Object.hasOwn on prototype-inherited private: true
    const held = (await import('../src/testing/index.ts')).model()
    const [ml, mr] = memoryPair()
    const ma = held.end(dial(ml), 'a')
    const mb = held.end(listen(mr), 'b')
    ma.send({ kind: 'tell', to: 'svc', event: 'proto' }, inherited)
    ma.send({ kind: 'tell', to: 'svc', event: 'explicit-false' }, { private: false })
    await new Promise((resolve) => setImmediate(resolve))
    ma.close()
    mb.close()
    await new Promise((resolve) => setImmediate(resolve))
    held.check()
  })

  it('stops a Following via Symbol.dispose (using), idempotently on live and closed links', async () => {
    const [left, right] = memoryPair()
    const backend = desk()
    const a = dial(left)
    const b = listen(right)
    const unfollows: Traffic[] = []
    a.onTraffic((t) => { if (t.direction === 'out' && !('private' in t) && t.kind === 'unfollow') unfollows.push(t) })
    join(b, backend.port)
    const toBackend = join(a, desk().port)
    {
      using sub = toBackend.follow('f', 'v', {}, () => {}, () => {})
      await turn()
      expect(backend.views).toHaveLength(1)
      expect(backend.views[0]!.stopped).toBe(0)
      // Calling dispose early and letting `using` dispose again at block exit stays idempotent (one unfollow frame)
      sub[Symbol.dispose]()
    }
    await turn()
    expect(backend.views[0]!.stopped).toBe(1)
    expect(unfollows).toHaveLength(1)

    // Scope exit alone sends unfollow
    {
      using _sub2 = toBackend.follow('f', 'v2', {}, () => {}, () => {})
      await turn()
      expect(backend.views).toHaveLength(2)
      expect(backend.views[1]!.stopped).toBe(0)
    }
    await turn()
    expect(backend.views[1]!.stopped).toBe(1)
    expect(unfollows).toHaveLength(2)

    // Calling stop() before scope exit does not throw or double-send unfollow
    {
      using sub3 = toBackend.follow('f', 'v3', {}, () => {}, () => {})
      await turn()
      sub3.stop()
    }
    await turn()
    expect(backend.views[2]!.stopped).toBe(1)
    expect(unfollows).toHaveLength(3)

    // Already-closed link returns a Disposable Following whose dispose never throws
    a.close()
    await turn()
    const overs: Failure[] = []
    {
      using closedSub = toBackend.follow('f', 'v4', {}, () => {}, (failure) => { overs.push(failure) })
      closedSub.stop()
      closedSub[Symbol.dispose]()
    }
    expect(overs).toEqual([{ kind: 'disconnected', message: 'The link closed' }])
  })

  it('supports using / Symbol.dispose on Peer, trackedLink, trackedJoin, memoryEnds, model().end(), and desk()', async () => {
    // Desk following supports Symbol.dispose
    const d = desk()
    const sub = d.port.follow('f', 'v', {}, () => {}, () => {})
    sub[Symbol.dispose]?.()
    expect(d.views[0]!.stopped).toBe(1)

    // trackedLink, trackedJoin (Peer), memoryEnds, and model().end()
    await everyOrder((schedule) => {
      const resA = schedule.resource('a')
      const resB = schedule.resource('b')
      const [l, r] = scheduledPair(schedule, ['a', 'b'], { tracked: true, resources: [resA, resB] })
      const backend = desk()
      let endedA = 0
      let endedB = 0
      {
        using a = trackedLink(dial(l), schedule, resA)
        using b = trackedLink(listen(r), schedule, resB)
        a.onEnd(() => { endedA++ })
        b.onEnd(() => { endedB++ })
        const peer: Peer = trackedJoin(a, desk().port, schedule, resA)
        trackedJoin(b, backend.port, schedule, resB)
        {
          using _s = peer.follow('f', 'v', {}, () => {}, () => {})
        }
      }
      const held = model()
      const ends = memoryEnds(schedule, { tracked: true }, held)
      let modelEnded = 0
      {
        using ma = ends.a
        ma.onEnd(() => { modelEnded++ })
      }
      return () => {
        expect([endedA, endedB, modelEnded]).toEqual([1, 1, 1])
      }
    })
  })
})

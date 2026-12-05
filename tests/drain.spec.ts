// Link.drain() flush-acked barrier: watermark isolation, backpressure/waiting, overtaken shown frames,
// chunked multi-part frames, disconnect + resume, ending mid-drain, re-entrant onFrame/onEnd calls,
// peer-hold boundary, and deterministic @apackdev/orderings schedules.
import { describe, expect, it } from 'vitest'
import { auditIndependence, everyOrder, type Schedule } from '@apackdev/orderings'
import { accept, dial, join, listen, memoryPair, type Ending, type Frame, type Link, type Peer } from '../src/index.ts'
import { desk, droppingMemoryEnds, memoryEnds, scheduledPair, trackedJoin, trackedLater, trackedLink, underModel } from '../src/testing/index.ts'

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })
const tell = (event: unknown): Frame => ({ kind: 'tell', to: 'x', event })
const shown = (id: number, update: unknown): Frame => ({ kind: 'shown', id, update })
const wire = (...said: unknown[]): string => JSON.stringify(said)
const HELLO = { link: 1, session: 'bare', taken: 0 }

/** Probes whether a promise is already settled after flushing microtasks. */
const settled = async (promise: Promise<void>): Promise<boolean> => {
  let done = false
  void promise.then(() => { done = true })
  await Promise.resolve()
  await Promise.resolve()
  return done
}

describe('Link.drain()', () => {
  it('resolves immediately on an empty/idle link and on an already-closed link', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    expect(await settled(a.drain())).toBe(true)
    expect(await settled(b.drain())).toBe(true)

    a.close()
    await turn()
    expect(await settled(a.drain())).toBe(true)
    expect(await settled(b.drain())).toBe(true)
  })

  it('resolves only after frames up to its watermark are acknowledged, without being delayed by later frames', async () => {
    const [bare, right] = memoryPair()
    const a = dial(right)
    bare.send(wire(HELLO))
    await turn()

    // Send frame 1 (kept, seq 1) and capture drain #1
    a.send(tell('one'))
    const d1 = a.drain()
    // Send frame 2 (kept, seq 2) and capture drain #2
    a.send(tell('two'))
    const d2 = a.drain()
    await turn()

    expect(await settled(d1)).toBe(false)
    expect(await settled(d2)).toBe(false)

    // Acking seq 1 resolves d1 immediately, while d2 stays pending
    bare.send(wire({ taken: 1 }))
    await turn()
    expect(await settled(d1)).toBe(true)
    expect(await settled(d2)).toBe(false)

    // Acking seq 2 resolves d2, and a subsequent idle drain resolves immediately
    bare.send(wire({ taken: 2 }))
    await turn()
    expect(await settled(d2)).toBe(true)
    expect(await settled(a.drain())).toBe(true)
  })

  it('captures distinct watermarks for overlapping drains inside waiting under backpressure', async () => {
    const [bare, right] = memoryPair()
    const a = dial(right, { bound: { kept: { frames: 1, size: 1 << 20 } } })
    bare.send(wire(HELLO))
    await turn()

    // seq 1 fills kept
    a.send(tell('f1'))
    const d1 = a.drain()
    // f2 waits (waiting=1)
    a.send(tell('f2'))
    const d2 = a.drain()
    // f3 waits (waiting=2)
    a.send(tell('f3'))
    const d3 = a.drain()
    // f4 sent after d3 (waiting=3) — must not delay d3!
    a.send(tell('f4'))
    await turn()

    expect([a.kept(), a.waiting()]).toEqual([1, 3])
    expect([await settled(d1), await settled(d2), await settled(d3)]).toEqual([false, false, false])

    // Ack seq 1 -> resolves d1, pumps f2 as seq 2 (pins d2.seq = 2)
    bare.send(wire({ taken: 1 }))
    await turn()
    expect([await settled(d1), await settled(d2), await settled(d3)]).toEqual([true, false, false])

    // Ack seq 2 -> resolves d2, pumps f3 as seq 3 (pins d3.seq = 3)
    bare.send(wire({ taken: 2 }))
    await turn()
    expect([await settled(d1), await settled(d2), await settled(d3)]).toEqual([true, true, false])

    // Ack seq 3 -> resolves d3 even though f4 (seq 4) is still unacked!
    bare.send(wire({ taken: 3 }))
    await turn()
    expect(await settled(d3)).toBe(true)
    expect(a.kept()).toBe(1)

    bare.send(wire({ taken: 4 }))
    await turn()
    expect(a.kept()).toBe(0)
  })

  it('keeps an already-pinned drain intact when partial acks pump later waiting frames', async () => {
    const [bare, right] = memoryPair()
    const a = dial(right, { bound: { kept: { frames: 2, size: 1 << 20 } } })
    bare.send(wire(HELLO))
    await turn()

    // Fill kept with 2 frames (seq 1, 2) and pin d1 at seq 2 (behind = 0)
    a.send(tell('f1'))
    a.send(tell('f2'))
    const d1 = a.drain()
    // f3 waits (waiting = 1); d2 has behind = 1
    a.send(tell('f3'))
    const d2 = a.drain()
    await turn()

    // Partial ack (taken: 1) leaves d1 still pending (seq 2) while pumping f3 as seq 3
    bare.send(wire({ taken: 1 }))
    await turn()
    expect([await settled(d1), await settled(d2)]).toEqual([false, false])

    // Acking seq 2 must still resolve d1 (behind must stay 0, never underflow to -1)
    bare.send(wire({ taken: 2 }))
    await turn()
    expect([await settled(d1), await settled(d2)]).toEqual([true, false])

    bare.send(wire({ taken: 3 }))
    await turn()
    expect(await settled(d2)).toBe(true)
  })

  it('handles overtaken shown frames in waiting and waits for all parts of chunked frames', async () => {
    const [bare, right] = memoryPair()
    const a = dial(right, { part: 64, bound: { kept: { frames: 1, size: 1 << 20 } } })
    bare.send(wire(HELLO))
    await turn()

    // seq 1 fills kept
    a.send(tell('first'))
    // shown(1, 'v1') goes to waiting (slot 0)
    a.send(shown(1, 'v1'))
    const dShown = a.drain()
    // shown(1, 'v2') overtakes slot 0 in place (waiting length stays 1)
    a.send(shown(1, 'v2'))
    // Large tell goes to waiting (slot 1), will split into multiple parts
    a.send(tell('x'.repeat(180)))
    const dChunked = a.drain()
    await turn()

    expect([a.kept(), a.waiting()]).toEqual([1, 2])
    expect(await settled(dShown)).toBe(false)
    expect(await settled(dChunked)).toBe(false)

    // Ack seq 1 -> pumps overtaken shown(1, 'v2') as seq 2
    bare.send(wire({ taken: 1 }))
    await turn()
    expect(await settled(dShown)).toBe(false)

    // Ack seq 2 -> resolves dShown, pumps chunked tell across multiple seqs (3..N)
    bare.send(wire({ taken: 2 }))
    await turn()
    expect(await settled(dShown)).toBe(true)
    expect(await settled(dChunked)).toBe(false)
    const parts = a.kept()
    expect(parts).toBeGreaterThan(2)

    // Acking only partial parts does NOT resolve dChunked
    bare.send(wire({ taken: 2 + parts - 1 }))
    await turn()
    expect(await settled(dChunked)).toBe(false)

    // Acking the final part resolves dChunked
    bare.send(wire({ taken: 2 + parts }))
    await turn()
    expect(await settled(dChunked)).toBe(true)
  })

  it('resolves across disconnect + reconnect/resume (including via hello.taken)', async () => {
    const b = listen()
    const heard: Frame[] = []
    b.onFrame((f) => { heard.push(f) })

    // 1. Frames waiting on a listener before any peer connects
    b.send(tell('before-hello'))
    const dBeforeHello = b.drain()
    expect(await settled(dBeforeHello)).toBe(false)

    // 2. Connect with a reopening dialer, send, drop before ack arrives, and reconnect
    let currentLeft: ReturnType<typeof memoryPair>[0] | undefined
    const waits: Array<() => void> = []
    const a = dial(() => {
      const [left, right] = memoryPair()
      currentLeft = left
      b.carry(right)
      return left
    }, {
      reopen: {
        clock: {
          after: (_, run) => {
            let off = false
            waits.push(() => { if (!off) run() })
            return () => { off = true }
          },
        },
      },
    })

    const aHeard: Frame[] = []
    a.onFrame((f) => { aHeard.push(f) })
    await turn()
    expect(await settled(dBeforeHello)).toBe(true)
    expect(aHeard).toEqual([tell('before-hello')])

    // Intercept b's outgoing taken by dropping right after a sends, before ack crosses back
    a.send(tell('across-drop'))
    const dDrop = a.drain()
    expect(await settled(dDrop)).toBe(false)
    currentLeft!.close()
    await turn()
    expect(await settled(dDrop)).toBe(false)

    // While disconnected, send another frame and register a second drain
    a.send(tell('while-disconnected'))
    const dOffline = a.drain()
    expect(await settled(dOffline)).toBe(false)

    // Trigger reopen -> resume exchanges hello.taken and delivers remaining frames
    for (const run of waits.splice(0)) run()
    await turn()
    await turn()
    expect(await settled(dDrop)).toBe(true)
    expect(await settled(dOffline)).toBe(true)
    expect(heard).toEqual([tell('across-drop'), tell('while-disconnected')])

    // 3. Direct hello.taken resolution on reconnect when peer already received frame before drop
    const [bare1, right1] = memoryPair()
    const srv = listen()
    const srvSaid: Array<{ session?: string }> = []
    bare1.onData((text) => { srvSaid.push(...(JSON.parse(text as string) as Array<{ session?: string }>)) })
    srv.carry(right1)
    bare1.send(wire(HELLO))
    await turn()
    srv.send(tell('already-taken'))
    const dResumeAck = srv.drain()
    await turn()
    expect(await settled(dResumeAck)).toBe(false)
    bare1.close()
    await turn()
    const [bare2, right2] = memoryPair()
    srv.carry(right2)
    bare2.send(wire({ ...HELLO, resumes: srvSaid[0]!.session, taken: 1 }))
    await turn()
    expect(await settled(dResumeAck)).toBe(true)

    a.close()
    b.close()
    srv.close()
  })

  it('resolves when the link ends mid-drain for close, disconnect, protocol error, overrun, or quiet timeout', async () => {
    // 1. close()
    {
      const [left] = memoryPair()
      const a = dial(left)
      a.send(tell(1))
      const d = a.drain()
      expect(await settled(d)).toBe(false)
      a.close('ended')
      expect(await settled(d)).toBe(true)
    }

    // 2. disconnect on non-reopening link
    {
      const [left, right] = memoryPair()
      const a = dial(left)
      a.send(tell(1))
      const d = a.drain()
      expect(await settled(d)).toBe(false)
      right.close()
      await turn()
      expect(await settled(d)).toBe(true)
    }

    // 3. protocol error (not a frame)
    {
      const [bare, right] = memoryPair()
      const a = dial(right)
      const ended: Ending[] = []
      a.onEnd((e) => { ended.push(e) })
      bare.send(wire(HELLO))
      await turn()
      a.send(tell(1))
      const d = a.drain()
      bare.send('not-json')
      await turn()
      expect(ended[0]?.why).toBe('not a frame')
      expect(await settled(d)).toBe(true)
    }

    // 4. overrun
    {
      const [left] = memoryPair()
      const a = dial(left, { bound: { kept: { frames: 1, size: 1 << 20 }, waiting: { frames: 1, size: 1 << 20 } } })
      const ended: Ending[] = []
      a.onEnd((e) => { ended.push(e) })
      a.send(tell(1))
      a.send(tell(2))
      const d = a.drain()
      expect(await settled(d)).toBe(false)
      a.send(tell(3))
      expect(ended[0]?.why).toBe('overrun')
      expect(await settled(d)).toBe(true)
    }

    // 5. there (quiet connection) timeout on single-connection link
    {
      const [bare, right] = memoryPair()
      const timers: Array<() => void> = []
      const a = dial(right, { there: { window: 100, clock: { after: (_, run) => { timers.push(run); return () => {} } } } })
      const ended: Ending[] = []
      a.onEnd((e) => { ended.push(e) })
      bare.send(wire(HELLO))
      await turn()
      a.send(tell(1))
      const d = a.drain()
      await turn()
      expect(await settled(d)).toBe(false)
      // Half window -> sends `there`, full window -> closes connection -> ends link -> resolves drain
      timers.shift()!()
      expect(await settled(d)).toBe(false)
      timers.shift()!()
      await turn()
      expect(ended).toEqual([{ why: 'closed' }])
      expect(await settled(d)).toBe(true)
    }
  })

  it('works when called from inside onFrame and onEnd listeners', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const heardA: Frame[] = []
    let drainFromOnFrame: Promise<void> | undefined
    let drainFromOnEnd: Promise<void> | undefined
    let onEndRanBeforeDrain = false

    a.onFrame((f) => { heardA.push(f) })
    b.onFrame(() => {
      b.send(tell('reply'))
      drainFromOnFrame = b.drain()
    })
    a.onEnd(() => {
      drainFromOnEnd = a.drain()
      onEndRanBeforeDrain = true
    })

    a.send(tell('ping'))
    await turn()
    await turn()
    expect(drainFromOnFrame).toBeDefined()
    expect(await settled(drainFromOnFrame!)).toBe(true)
    expect(heardA).toEqual([tell('reply')])

    // Pending drain resolves after onEnd runs AND strictly ahead of any drain() called inside onEnd
    const resolutionOrder: string[] = []
    const [l2] = memoryPair()
    const a2 = dial(l2)
    let endedFlag = false
    a2.onEnd(() => {
      endedFlag = true
      drainFromOnEnd = a2.drain().then(() => { resolutionOrder.push('from-onEnd') })
    })
    a2.send(tell('pending'))
    const pending = a2.drain().then(() => {
      expect(endedFlag).toBe(true)
      resolutionOrder.push('before-close')
    })
    a2.close()
    await Promise.all([pending, drainFromOnEnd!])
    expect(resolutionOrder).toEqual(['before-close', 'from-onEnd'])
    expect(onEndRanBeforeDrain).toBe(false)
    a.close()
    expect(onEndRanBeforeDrain).toBe(true)
  })

  it('coalesces repeated drain() calls at the same watermark and handles thousands of backpressured barriers in O(1) amortized', async () => {
    const [bare, right] = memoryPair()
    const a = dial(right, { bound: { kept: { frames: 2, size: 1 << 20 }, waiting: { frames: 4096, size: 16 << 20 } } })
    bare.send(wire(HELLO))
    await turn()

    // Repeated drain() calls with no intervening send() coalesce to the same Promise (bounded memory on stalled link)
    a.send(tell('one'))
    const p1 = a.drain()
    const p2 = a.drain()
    const p3 = a.drain()
    expect(p2).toBe(p1)
    expect(p3).toBe(p1)
    // A new send() invalidates the coalesced barrier so the next drain captures the new watermark
    a.send(tell('two'))
    const p4 = a.drain()
    expect(p4).not.toBe(p1)
    bare.send(wire({ taken: 1 }))
    await turn()
    expect([await settled(p1), await settled(p4)]).toEqual([true, false])
    bare.send(wire({ taken: 2 }))
    await turn()
    expect(await settled(p4)).toBe(true)

    // 2,000 backpressured frames + 2,000 distinct drain barriers + trickle acks (O(1) amortized, triggers compaction)
    const count = 2000
    const barriers: Array<Promise<void>> = []
    for (let i = 1; i <= count; i++) {
      a.send(tell(i))
      barriers.push(a.drain())
    }
    const resolved = new Array<boolean>(count).fill(false)
    barriers.forEach((p, idx) => { void p.then(() => { resolved[idx] = true }) })
    await turn()
    expect(resolved[0]).toBe(false)

    // Trickle acks 1-by-1: every barrier resolves on its exact seq without quadratic stall
    for (let seq = 3; seq <= 2 + count; seq++) {
      bare.send(wire({ taken: seq }))
    }
    await turn()
    await Promise.all(barriers)
    expect(resolved.every(Boolean)).toBe(true)
    expect([a.kept(), a.waiting()]).toEqual([0, 0])
  })

  it('works on an accept()ed Link and coordinates peer-hold + link acks via Peer.drain()', async () => {
    // 1. accept()ed Link preserves drain() across rest destructuring
    const [lAcc, rAcc] = memoryPair()
    let accepted: Link | undefined
    const accepting = accept<string>((link) => { accepted = link })
    const client = dial(lAcc)
    const clientHeard: Frame[] = []
    client.onFrame((f) => { clientHeard.push(f) })
    accepting.take(rAcc, 'owner-1')
    await turn()
    expect(accepted).toBeDefined()
    accepted!.send(tell('from-accepted'))
    await accepted!.drain()
    expect(clientHeard).toEqual([tell('from-accepted')])
    accepting.close()

    // 2. Peer.drain() waits for held frames to release from caughtUp AND be acked by peer (distinct watermarks!)
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const releases: Array<() => void> = []
    const toB: Peer = join(a, desk({ follow: () => ({ caughtUp: (then) => { releases.push(then) } }) }).port)
    const backend = desk()
    join(b, backend.port)
    b.send({ kind: 'follow', id: 1, feature: 'f', view: 'v', args: {} })
    await turn()

    // Held tell #1 -> link.drain() resolves immediately, but toB.drain() waits for hold + peer ack!
    toB.tell('x', 'held-1')
    const peerDrain1 = toB.drain()
    expect(await settled(a.drain())).toBe(true)
    expect(await settled(peerDrain1)).toBe(false)

    // Held tell #2 -> second barrier captures its own watermark
    toB.tell('x', 'held-2')
    const peerDrain2 = toB.drain()
    expect(await settled(peerDrain2)).toBe(false)

    // Release ONLY round 1 -> peerDrain1 resolves once held-1 is acked; peerDrain2 stays pending!
    releases.shift()!()
    await peerDrain1
    expect(backend.told).toEqual([{ to: 'x', event: 'held-1' }])
    expect(await settled(peerDrain2)).toBe(false)

    // Release round 2 -> peerDrain2 resolves once held-2 is acked
    releases.shift()!()
    await peerDrain2
    expect(backend.told).toEqual([{ to: 'x', event: 'held-1' }, { to: 'x', event: 'held-2' }])

    // Peer.drain() when nothing is held delegates directly to link.drain()
    expect(await settled(toB.drain())).toBe(true)

    // Peer.drain() while held resolves cleanly if link closes before caughtUp ever fires
    toB.tell('x', 'never-released')
    const deadDrain = toB.drain()
    expect(await settled(deadDrain)).toBe(false)
    a.close()
    await deadDrain
    expect(await settled(toB.drain())).toBe(true)
  })
})

describe('Link.drain() under @apackdev/orderings', () => {
  it('always observes peer delivery before resolution across every interleaving of sends, backpressure, and close', async () => {
    const runs = await everyOrder((schedule) => underModel((held) => {
      const { a, b } = memoryEnds(schedule, { bound: { kept: { frames: 1, size: 1 << 20 } } }, held)
      const heardB: Frame[] = []
      const endedA: Ending[] = []
      b.onFrame((f) => { heardB.push(f) })
      a.onEnd((e) => { endedA.push(e) })
      let drained1 = false
      let drained2 = false
      let heardAtDrain1 = -1
      let heardAtDrain2 = -1
      let endedAtDrain1 = false
      let endedAtDrain2 = false

      schedule.does('a',
        ['send 1 and drain 1', () => {
          a.send(tell(1))
          void a.drain().then(() => {
            drained1 = true
            heardAtDrain1 = heardB.length
            endedAtDrain1 = endedA.length > 0
          })
        }],
        ['send 2 and drain 2', () => {
          a.send(tell(2))
          void a.drain().then(() => {
            drained2 = true
            heardAtDrain2 = heardB.length
            endedAtDrain2 = endedA.length > 0
          })
        }],
      )
      schedule.does('b', ['reply', () => { b.send(tell('ok')) }])

      return () => {
        expect([drained1, drained2]).toEqual([true, true])
        if (!endedAtDrain1) expect(heardAtDrain1).toBeGreaterThanOrEqual(1)
        if (!endedAtDrain2) expect(heardAtDrain2).toBeGreaterThanOrEqual(2)
      }
    }))
    expect(runs).toBeGreaterThan(10)
  })

  it('resolves across every drop, resume, and restart interleaving without hanging', async () => {
    const runs = await everyOrder((schedule) => {
      const ends = droppingMemoryEnds(schedule, { bound: { kept: { frames: 1, size: 1 << 20 } } })
      const heard: Frame[] = []
      const endedA: Ending[] = []
      ends.b.onFrame((f) => { heard.push(f) })
      ends.a.onEnd((e) => { endedA.push(e) })
      let drained = false
      let heardAtDrain = 0
      let endedAtDrain = false

      schedule.does('a',
        ['send 1', () => { ends.a.send(tell(1)) }],
        ['send 2 and drain', () => {
          ends.a.send(tell(2))
          void ends.a.drain().then(() => {
            drained = true
            heardAtDrain = heard.length
            endedAtDrain = endedA.length > 0
          })
        }],
      )
      schedule.does('net', ['drop', () => { ends.drop() }])

      return () => {
        expect(drained).toBe(true)
        if (!endedAtDrain) expect(heardAtDrain).toBe(2)
      }
    })
    expect(runs).toBeGreaterThan(20)
  })

  it('resolves across every restart (lost) interleaving without hanging', async () => {
    const runs = await everyOrder((schedule) => {
      const ends = droppingMemoryEnds(schedule)
      let drained = false
      schedule.does('a',
        ['send and drain', () => {
          ends.a.send(tell(1))
          void ends.a.drain().then(() => { drained = true })
        }],
      )
      schedule.does('b', ['restart', () => { ends.restart() }])
      return () => {
        expect(drained).toBe(true)
      }
    })
    expect(runs).toBeGreaterThan(5)
  })

  it('preserves wakeup-tree DPOR soundness with trackedLink.drain()', async () => {
    const scenario = (schedule: Schedule) => {
      const resA = schedule.resource('a')
      const resB = schedule.resource('b')
      const [left, right] = scheduledPair(schedule, ['a', 'b'], { tracked: true, resources: [resA, resB] })
      const a: Link = trackedLink(dial(left, { later: trackedLater(schedule, { label: 'laterA' }, resA) }), schedule, resA)
      const b: Link = trackedLink(listen(right, { later: trackedLater(schedule, { label: 'laterB' }, resB) }), schedule, resB)
      let drained = false
      const peerB = trackedJoin(b, desk().port, schedule, resB)
      let peerDrained = false
      schedule.does('a',
        ['send', () => { a.send(tell(1)) }],
        ['drain', () => { void a.drain().then(() => { drained = true }) }],
      )
      schedule.does('b',
        ['tell', () => { peerB.tell('x', 2) }],
        ['peer drain', () => { void peerB.drain().then(() => { peerDrained = true }) }],
      )
      return () => {
        expect([drained, peerDrained]).toEqual([true, true])
      }
    }
    expect(await everyOrder(scenario)).toBeGreaterThan(0)
    const audited = await auditIndependence(scenario, { seed: 7, runs: 20, swaps: 40 })
    expect(audited.violation).toBeUndefined()
    expect(audited.checked).toBeGreaterThan(0)
  })
})

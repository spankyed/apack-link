import * as vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { accept, bytesOf, join, dial, json, LEAST, listen, LINK, memoryPair, port, socket, type Ending, type Frame, type Link, type Message, type Transport } from '../src/index.ts'
import { only } from './support/only.ts'
import { everyOrder, type Schedule } from '@apackdev/orderings'
import { asking, desk, scheduledPair } from '../src/testing/index.ts'
import { msgpack } from './support/msgpack.ts'

const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })
const tell = (event: unknown): Frame => ({ kind: 'tell', to: 'x', event })
const told = (frames: readonly Frame[]): unknown[] => frames.map((frame) => frame.kind === 'tell' && frame.event)
/** A batch, as one end puts it on the wire. */
const wire = (...said: unknown[]): string => JSON.stringify(said)
/** A hello, as a bare end says it. */
const HELLO = { link: 1, session: 'the bare end', taken: 0 }
const hello = wire(HELLO)
/** A hello as a link says it: its session is its own. */
const saidHello = { link: 1, session: expect.any(String), taken: 0 }

/** Two ends on a schedule, each direction a lane of its own, and what each has heard. */
const joined = (schedule: Schedule) => {
  const [left, right] = scheduledPair(schedule)
  const a = dial(left)
  const b = listen(right)
  const heard = { a: [] as Frame[], b: [] as Frame[] }
  const ended = { a: [] as Ending[], b: [] as Ending[] }
  a.onFrame((frame) => { heard.a.push(frame) })
  b.onFrame((frame) => { heard.b.push(frame) })
  a.onEnd((ending) => { ended.a.push(ending) })
  b.onEnd((ending) => { ended.b.push(ending) })
  return { a, b, heard, ended }
}

/** One end of a link, and the bare other end of what carries it, to say to it what a link would not. */
const facing = () => {
  const [bare, right] = memoryPair()
  const b = dial(right)
  const heard: Frame[] = []
  const ended: Ending[] = []
  b.onFrame((frame) => { heard.push(frame) })
  b.onEnd((ending) => { ended.push(ending) })
  return { bare, heard, ended }
}

describe('a link', () => {
  it('hands over frames of every kind in the order they were sent', async () => {
    const sent: Frame[] = [
      { kind: 'follow', id: 1, feature: 'threads', view: 'list', args: {} },
      { kind: 'ask', id: 1, to: 'threads', name: 'CREATE', args: { topic: 'one' } },
      { kind: 'shown', id: 1, update: ['one'] },
      { kind: 'progress', id: 1, update: 'half' },
      { kind: 'tell', to: 'panel', event: { type: 'CREATED' } },
      { kind: 'answer', id: 1, outcome: { ok: true } },
      { kind: 'unfollow', id: 1 },
    ]
    await everyOrder((schedule) => {
      const { a, heard, ended } = joined(schedule)
      for (const frame of sent) a.send(frame)
      return () => {
        expect(heard.b).toEqual(sent)
        expect(ended.b).toEqual([])
      }
    })
  })

  it('carries both ways at once, each way numbered on its own', async () => {
    const orderings = await everyOrder((schedule) => {
      const { a, b, heard, ended } = joined(schedule)
      // Each in a turn of its own, so each crosses as a batch of its own.
      a.send(tell(1))
      schedule.does('a', ['sends 3', () => a.send(tell(3))])
      schedule.does('b', ['sends 2', () => b.send(tell(2))])
      return () => {
        expect(told(heard.b)).toEqual([1, 3])
        expect(told(heard.a)).toEqual([2])
        expect([ended.a, ended.b]).toEqual([[], []])
      }
    })
    expect(orderings).toBeGreaterThan(1)
  })

  it('refuses a frame that cannot be put into text, alone: the next one arrives, and nothing is missing before it', async () => {
    await everyOrder((schedule) => {
      const { a, heard, ended } = joined(schedule)
      a.send(tell('before'))
      expect(() => a.send(tell({ big: 1n }))).toThrow(TypeError)
      a.send(tell('after'))
      return () => {
        expect(told(heard.b)).toEqual(['before', 'after'])
        expect(ended.b).toEqual([])
      }
    })
  })

  it('closes, saying why, when a frame arrives that is not the next one', async () => {
    const { bare, heard, ended } = facing()
    bare.send(hello)
    bare.send(wire({ seq: 2, frame: tell('second') }))
    bare.send(wire({ seq: 1, frame: tell('first') }))
    await turn()
    expect(heard).toEqual([])
    expect(ended).toEqual([{ why: 'out of order', expected: 1, got: 2 }])
  })

  it('closes when the same frame arrives twice, having handed it over once', async () => {
    const { bare, heard, ended } = facing()
    const text = wire({ seq: 1, frame: tell('once') })
    bare.send(hello)
    bare.send(text)
    bare.send(text)
    await turn()
    expect(heard).toHaveLength(1)
    expect(ended).toEqual([{ why: 'out of order', expected: 2, got: 1 }])
  })

  it('closes when what arrives is not a frame, saying how long it was and not what it said', async () => {
    for (const text of ['{ not json', '7', 'null', '[]', JSON.stringify({ seq: 1, frame: tell('not in a batch') }), wire({ seq: 1 }), wire({ seq: 1, frame: { id: 1 } }), wire(7)]) {
      const { bare, heard, ended } = facing()
      bare.send(hello)
      bare.send(text)
      await turn()
      expect(heard).toEqual([])
      expect(ended).toEqual([{ why: 'not a frame', size: text.length }])
    }
  })

  it('tells both ends once when either closes, and sends nothing after', async () => {
    await everyOrder((schedule) => {
      const { a, b, heard, ended } = joined(schedule)
      a.send(tell('sent'))
      schedule.does('b', ['closes', () => { b.close(); b.close() }])
      schedule.does('a', ['sends late', () => { a.send(tell('late')) }])
      return () => {
        expect(heard.b.length).toBeLessThanOrEqual(2)
        expect([ended.a, ended.b]).toEqual([[{ why: 'closed' }], [{ why: 'closed' }]])
        // One that asks after it has closed is told at once, and what is sent then goes nowhere.
        const late: Ending[] = []
        a.onEnd((ending) => { late.push(ending) })
        expect(late).toEqual([{ why: 'closed' }])
        const before = heard.b.length
        a.send(tell('after the end'))
        expect(heard.b).toHaveLength(before)
      }
    })
  })

  it('hands nothing to what carries it once it has closed', () => {
    const texts: string[] = []
    const a = dial({ send: (text) => { texts.push(text as string) }, onData: () => {}, onClose: () => {}, close: () => {} })
    a.send(tell('before'))
    a.close()
    a.send(tell('after'))
    a.close('ended')
    // What was sent before it closed left as it closed, and nothing after.
    expect(texts.map((text) => JSON.parse(text))).toEqual([[saidHello, { seq: 1, frame: tell('before') }]])
  })

  it('takes a batch that arrives as bytes', async () => {
    const { bare, heard, ended } = facing()
    bare.send(new TextEncoder().encode(wire(HELLO, { seq: 1, frame: tell('as bytes ✓') })))
    await turn()
    expect(told(heard)).toEqual(['as bytes ✓'])
    expect(ended).toEqual([])
  })

  it('is closed by what carries it going, after what was sent before it went', async () => {
    const { bare, heard, ended } = facing()
    bare.send(wire(HELLO, { seq: 1, frame: tell('last') }))
    bare.close()
    expect(ended).toEqual([])
    await turn()
    expect(told(heard)).toEqual(['last'])
    expect(ended).toEqual([{ why: 'closed' }])
  })
})

describe('one write a turn', () => {
  /** What carries a link, noting each text handed to it. */
  const counted = () => {
    const [left, right] = memoryPair()
    const texts: string[] = []
    const send = left.send
    left.send = (text) => { texts.push(text as string); send(text) }
    return { left, right, texts }
  }

  it('sends a thousand frames said in one turn as one text, and they arrive in order', async () => {
    const { left, right, texts } = counted()
    const a = dial(left)
    const heard: Frame[] = []
    listen(right).onFrame((frame) => { heard.push(frame) })
    const sent = Array.from({ length: 1000 }, (_, at) => tell(at))
    for (const frame of sent) a.send(frame)
    await turn()
    expect(texts).toHaveLength(1)
    expect(heard).toEqual(sent)
  })

  it('leaves no gap where a frame in the middle was refused', async () => {
    const { left, right, texts } = counted()
    const a = dial(left)
    const heard: Frame[] = []
    const ended: Ending[] = []
    const b = listen(right)
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    for (let at = 0; at < 1000; at++) {
      if (at === 500) expect(() => a.send(tell({ big: 1n }))).toThrow(TypeError)
      else a.send(tell(at))
    }
    await turn()
    a.send(tell('next turn'))
    await turn()
    expect(texts).toHaveLength(2)
    expect(told(heard)).toEqual([...Array.from({ length: 1000 }, (_, at) => at).filter((at) => at !== 500), 'next turn'])
    expect(ended).toEqual([])
  })

  it('sends what is said in another turn as another text, when the link is given what says when a turn ends', async () => {
    const [left, right] = memoryPair()
    const texts: string[] = []
    const send = left.send
    left.send = (text) => { texts.push(text as string); send(text) }
    const turns: Array<() => void> = []
    const a = dial(left, { later: (run) => { turns.push(run) } })
    const heard: Frame[] = []
    listen(right).onFrame((frame) => { heard.push(frame) })
    a.send(tell(1))
    a.send(tell(2))
    turns.shift()!()
    a.send(tell(3))
    turns.shift()!()
    await turn()
    expect(texts.map((text) => (JSON.parse(text) as unknown[]).length)).toEqual([3, 1])
    expect(told(heard)).toEqual([1, 2, 3])
  })
})

describe('a batch', () => {
  it('is taken in order, and nothing in it after what ended the link', async () => {
    for (const [after, why] of [
      [{ bye: 'ended' }, { why: 'goodbye', bye: 'ended' }],
      [{ seq: 3, frame: tell('out of place') }, { why: 'out of order', expected: 2, got: 3 }],
    ] as const) {
      const { bare, heard, ended } = facing()
      bare.send(wire(HELLO, { seq: 1, frame: tell('first') }, after, { seq: 2, frame: tell('after the end') }))
      await turn()
      expect(told(heard)).toEqual(['first'])
      expect(ended).toEqual([why])
    }
  })
})

describe('hello', () => {
  it('is the first thing each end says', async () => {
    const [bare, right] = memoryPair()
    const texts: string[] = []
    bare.onData((text) => { texts.push(text as string) })
    dial(right).send(tell('after'))
    await turn()
    expect(texts.map((text) => JSON.parse(text))).toEqual([[saidHello, { seq: 1, frame: tell('after') }]])
  })

  it('refuses an end that says another number, naming both', async () => {
    const { bare, heard, ended } = facing()
    bare.send(wire({ ...HELLO, link: LINK + 1 }, { seq: 1, frame: tell('from another link') }))
    await turn()
    expect(heard).toEqual([])
    expect(ended).toEqual([{ why: 'version', mine: LINK, theirs: LINK + 1 }])
  })

  it('is waited for: a frame from an end that has not said it is not taken', async () => {
    const { bare, heard, ended } = facing()
    const text = wire({ seq: 1, frame: tell('unannounced') })
    bare.send(text)
    await turn()
    expect(heard).toEqual([])
    expect(ended).toEqual([{ why: 'not a frame', size: text.length }])
  })

  it('takes no number: the first frame after it is the first', async () => {
    await everyOrder((schedule) => {
      const { a, b, heard, ended } = joined(schedule)
      a.send(tell('first'))
      b.send(tell('first back'))
      return () => {
        expect([told(heard.b), told(heard.a)]).toEqual([['first'], ['first back']])
        expect([ended.a, ended.b]).toEqual([[], []])
      }
    })
  })
})

describe('goodbye', () => {
  for (const bye of ['restarting', 'ended'] as const) {
    it(`ends the other end saying it was ${bye}, after everything sent before it`, async () => {
      await everyOrder((schedule) => {
        const { a, b, heard, ended } = joined(schedule)
        a.send(tell('before'))
        b.send(tell('crossing'))
        schedule.does('a', ['says goodbye', () => { a.send(tell('last')); a.close(bye) }])
        return () => {
          expect(told(heard.b)).toEqual(['before', 'last'])
          expect(ended.b).toEqual([{ why: 'goodbye', bye }])
          expect(ended.a).toEqual([{ why: 'closed' }])
        }
      })
    })
  }

  it('is not said by an end that only closes, or by one already closed', async () => {
    await everyOrder((schedule) => {
      const { a, b, ended } = joined(schedule)
      schedule.does('a', ['closes', () => { a.close() }], ['says goodbye late', () => { a.close('ended') }])
      schedule.does('b', ['sends', () => { b.send(tell('crossing')) }])
      return () => {
        expect([ended.a, ended.b]).toEqual([[{ why: 'closed' }], [{ why: 'closed' }]])
      }
    })
  })
})

describe('what the other end says it took', () => {
  it('ends the link when it is more than was sent, or less than it said before', async () => {
    for (const taken of [[3], [2, 1]]) {
      const [bare, right] = memoryPair()
      const a = dial(right)
      const ended: Ending[] = []
      a.onEnd((ending) => { ended.push(ending) })
      a.send(tell(1))
      a.send(tell(2))
      bare.send(hello)
      for (const said of taken) bare.send(wire({ taken: said }))
      await turn()
      expect([taken, ended]).toEqual([taken, [{ why: 'not a frame', size: wire({ taken: taken.at(-1) }).length }]])
    }
  })
})

describe('what arrives as a frame', () => {
  it('ends the link when it is not one of the frames there are, saying how many bytes and not what', async () => {
    const failure = { kind: 'gone', message: 'It went' }
    for (const frame of [
      { kind: 'bytes', id: 1 },
      { kind: 'tell', event: 1 },
      { kind: 'tell', to: 7, event: 1 },
      { kind: 'ask', to: 'x', name: 'ASK', args: {} },
      { kind: 'ask', id: 0, to: 'x', name: 'ASK', args: {} },
      { kind: 'ask', id: 1, to: 'x', name: 7, args: {} },
      { kind: 'ask', id: 1, name: 'ASK', args: {} },
      { kind: 'left', id: -1 },
      { kind: 'left', id: 1.5 },
      { kind: 'left', id: '1' },
      { kind: 'progress', id: 2 ** 53, update: 1 },
      { kind: 'answer', outcome: { ok: true } },
      { kind: 'follow', id: 1, feature: 'x', args: {} },
      { kind: 'follow', id: 1, feature: 7, view: 'list', args: {} },
      { kind: 'shown', id: null, update: 1 },
      { kind: 'unfollow' },
      { kind: 'over', id: 1 },
      { kind: 'over', id: 1, failure: 'gone' },
      { kind: 'over', id: 1, failure: { kind: 'gone' } },
      { kind: 'over', id: 1, failure: { kind: 7, message: 'It went' } },
      { kind: 'over', id: 0, failure },
    ]) {
      const { bare, heard, ended } = facing()
      const text = wire({ seq: 1, frame })
      bare.send(hello)
      bare.send(text)
      await turn()
      expect([frame, heard]).toEqual([frame, []])
      expect([frame, ended]).toEqual([frame, [{ why: 'not a frame', size: text.length }]])
    }
  })

  it('is handed on as the frame it is and nothing else, with what it carries for a system left as it came', async () => {
    const { bare, heard, ended } = facing()
    const carried = [null, 0, 'text', [1, { deep: [true] }], { kind: 'tell', id: 'not a frame\'s own' }]
    const frames: Frame[] = [
      ...carried.map((event): Frame => ({ kind: 'tell', to: 'x', event })),
      ...carried.map((outcome, at): Frame => ({ kind: 'answer', id: at + 1, outcome })),
      { kind: 'ask', id: 1, to: 'x', name: 'ASK', args: carried },
      { kind: 'left', id: 1 },
      { kind: 'progress', id: 1, update: carried },
      { kind: 'follow', id: 1, feature: 'x', view: 'list', args: carried },
      { kind: 'shown', id: 1, update: carried },
      { kind: 'unfollow', id: 1 },
      { kind: 'over', id: 1, failure: { kind: 'gone', message: 'It went' } },
    ]
    bare.send(wire(HELLO, ...frames.map((frame, at) => ({ seq: at + 1, frame: { ...frame, more: 'than a frame has' } })), { seq: frames.length + 1, frame: { kind: 'tell', to: 'x' } }))
    await turn()
    expect(heard).toEqual([...frames, { kind: 'tell', to: 'x', event: undefined }])
    expect(heard.some((frame) => 'more' in frame)).toBe(false)
    expect(ended).toEqual([])
  })
})

describe('a size', () => {
  const bytes = (text: string): number => new TextEncoder().encode(text).length

  it('is in bytes, of text as it crosses: a frame as a tap is told of it, at both ends', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const b = listen(right)
    const out: number[] = []
    const in_: number[] = []
    a.onTraffic((traffic) => { out.push(traffic.size) })
    b.onTraffic((traffic) => { in_.push(traffic.size) })
    const frame = tell('✓ é 𝄞 \ud800 plain')
    a.send(frame, { cause: 'step ✓' })
    a.send(tell('plain'))
    await turn()
    const sizes = [bytes(JSON.stringify({ seq: 1, frame, cause: 'step ✓' })), bytes(JSON.stringify({ seq: 2, frame: tell('plain') }))]
    expect(sizes[0]).toBeGreaterThan(JSON.stringify({ seq: 1, frame, cause: 'step ✓' }).length)
    expect([out, in_]).toEqual([sizes, sizes])
  })

  it('is in bytes where what arrived was not a frame, as text or as bytes', async () => {
    const text = '["✓✓✓"'
    for (const message of [text, new TextEncoder().encode(text)]) {
      const { bare, ended } = facing()
      bare.send(hello)
      bare.send(message)
      await turn()
      expect(ended).toEqual([{ why: 'not a frame', size: bytes(text) }])
    }
  })

  it('is in bytes where what is kept is counted against its mark', () => {
    const [left] = memoryPair()
    // Forty characters, and more than a hundred bytes.
    const a = dial(left, { bound: { kept: { frames: 100, size: 100 } } })
    a.send(tell('✓'.repeat(40)))
    a.send(tell('waits'))
    expect([a.kept(), a.waiting()]).toEqual([1, 1])
  })

  it('is in bytes where what waits is counted against its bound', () => {
    const [left] = memoryPair()
    const a = dial(left, { bound: { kept: { frames: 1, size: 1 << 20 }, waiting: { frames: 100, size: 100 } } })
    const ended: Ending[] = []
    a.onEnd((ending) => { ended.push(ending) })
    a.send(tell('numbered'))
    // Forty-five characters and sixty-five bytes: two of it are past a hundred bytes, and not past a hundred characters.
    const waits = tell('✓'.repeat(10))
    a.send(waits)
    expect(ended).toEqual([])
    a.send(waits)
    expect(ended).toEqual([{ why: 'overrun', waiting: { frames: 2, size: 2 * bytes(JSON.stringify(waits)) }, bound: { frames: 100, size: 100 } }])
  })
})

describe('a frame larger than a frame may be', () => {
  const around = JSON.stringify(tell('')).length

  it('is refused where it is sent, alone: the link goes on, and nothing is missing before the next', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { bound: { frame: 1024 } })
    const heard: Frame[] = []
    listen(right).onFrame((frame) => { heard.push(frame) })
    const ended: Ending[] = []
    a.onEnd((ending) => { ended.push(ending) })
    const fits = tell('x'.repeat(1024 - around))
    a.send(fits)
    let thrown: unknown
    try { a.send(tell('x'.repeat(1024 - around + 1))) } catch (error) { thrown = error }
    // Nothing it says holds what the frame did.
    expect(thrown).toBeInstanceOf(RangeError)
    expect(thrown).toEqual(new RangeError('A frame is larger than may be sent'))
    // Its cause is counted with it, and both in bytes: four hundred characters here are twelve hundred bytes.
    expect(() => a.send(fits, { cause: 'c' })).toThrow(RangeError)
    expect(() => a.send(tell('✓'.repeat(400)))).toThrow(RangeError)
    expect(() => a.send(tell('small'), { cause: '✓'.repeat(400) })).toThrow(RangeError)
    a.send(tell('after'))
    await turn()
    expect(heard).toEqual([fits, tell('after')])
    expect(ended).toEqual([])
  })

  it('is found where it is prepared, as it would be where it is sent, with nothing sent', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { bound: { frame: 1024 } })
    const heard: Frame[] = []
    listen(right).onFrame((frame) => { heard.push(frame) })
    expect(() => a.prepare(tell('x'.repeat(1024 - around + 1)))).toThrow(RangeError)
    expect(() => a.prepare(tell('small'), { cause: 'x'.repeat(1024) })).toThrow(RangeError)
    expect(() => a.prepare(tell({ big: 1n }))).toThrow(TypeError)
    expect(a.prepare(tell('x'.repeat(1024 - around)))).toEqual({ prepared: 'tell', size: 1024 })
    await turn()
    expect(heard).toEqual([])
  })

  it('may be 64 MiB unless told, and is never told to be less than 1024 bytes', () => {
    const a = dial(memoryPair()[0])
    const most = 64 * 1024 * 1024
    expect(() => a.prepare(tell('x'.repeat(most - around)))).not.toThrow()
    expect(() => a.prepare(tell('x'.repeat(most - around + 1)))).toThrow(RangeError)
    expect(() => dial(memoryPair()[0], { bound: { frame: 1023 } })).toThrow(RangeError)
  })

  it('fails the one ask it was the answer to, and the next is answered', async () => {
    await everyOrder((schedule) => {
      const [left, right] = scheduledPair(schedule)
      const backend = desk({ ask: (asked) => { asked.ended({ ok: true, value: asked.args === 'large' ? 'x'.repeat(2000) : 'small' }) } })
      join(listen(right, { bound: { frame: 1024 } }), backend.port)
      const toBackend = join(dial(left), desk().port)
      const large = asking(toBackend, 'x', 'ASK', 'large')
      const small = asking(toBackend, 'x', 'ASK', 'small')
      return () => {
        expect(large.ended).toEqual([{ ok: false, failure: { kind: 'failed', message: 'A value could not be sent' } }])
        expect(small.ended).toEqual([{ ok: true, value: 'small' }])
      }
    })
  })

  it('is refused where it was said, when what a system says is held for its views', async () => {
    const [bare, there] = memoryPair()
    const texts: unknown[] = []
    bare.onData((text) => { texts.push(...JSON.parse(text as string) as unknown[]) })
    // A system whose view never says it has caught up: everything it says to the other end is held.
    const toOther = join(dial(there, { bound: { frame: 1024 } }), desk({ follow: () => ({ caughtUp: () => {} }) }).port)
    bare.send(wire(HELLO, { seq: 1, frame: { kind: 'follow', id: 1, feature: 'x', view: 'list', args: {} } }))
    await turn()
    toOther.tell('x', 'held')
    expect(() => toOther.tell('x', 'y'.repeat(2000))).toThrow(RangeError)
    await turn()
    expect(texts.filter((said) => typeof said === 'object' && said !== null && 'seq' in said)).toEqual([])
  })
})

describe('a frame prepared', () => {
  it('is sent as it was when it was prepared, whatever becomes of it after, in the place it is sent', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const heard: Array<{ frame: Frame; cause: string | undefined }> = []
    listen(right).onFrame((frame, cause) => { heard.push({ frame, cause }) })
    const event = { said: 'first' }
    const ready = a.prepare(tell(event), { cause: 'when prepared' })
    expect(ready.size).toBeGreaterThan(0)
    event.said = 'changed'
    a.send(tell('before'))
    // @ts-expect-error Sending options are rejected at compile time when sending a Prepared frame.
    void (() => { a.send(ready, { cause: 'when sent' }) })
    // @ts-expect-error Prepared is branded and cannot be forged as a plain object literal.
    void (() => { a.send({ prepared: 'tell', size: 1 }) })
    a.send(ready)
    a.send(tell('after'))
    await turn()
    expect(heard).toEqual([{ frame: tell('before'), cause: undefined }, { frame: tell({ said: 'first' }), cause: 'when prepared' }, { frame: tell('after'), cause: undefined }])
  })

  it('is put into text once', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    listen(right)
    let times = 0
    const ready = a.prepare(tell({ toJSON: () => { times++; return 'as text' } }))
    a.send(ready)
    await turn()
    expect(times).toBe(1)
  })

  it('is sent once, and by the link that prepared it', () => {
    const a = dial(memoryPair()[0])
    const b = dial(memoryPair()[0])
    const ready = a.prepare(tell(1))
    expect(() => b.send(ready)).toThrow(TypeError)
    a.send(ready)
    expect(() => a.send(ready)).toThrow(TypeError)
    expect(a.kept()).toBe(1)
  })

  it('is what a peer holds: what a system said is what crosses, though it changes while it is held, and is put into text once', async () => {
    const [bare, there] = memoryPair()
    const said: unknown[] = []
    bare.onData((text) => { said.push(...JSON.parse(text as string) as unknown[]) })
    // A view that says it has caught up when the spec has it say so: until then what the system says is held.
    let caughtUp: (() => void) | undefined
    const toOther = join(dial(there), desk({ follow: () => ({ caughtUp: (then) => { caughtUp = then } }) }).port)
    bare.send(wire(HELLO, { seq: 1, frame: { kind: 'follow', id: 1, feature: 'x', view: 'list', args: {} } }))
    await turn()
    let times = 0
    const event = { said: 'first', toJSON() { times++; return { said: this.said } } }
    toOther.tell('x', event)
    event.said = 'changed'
    caughtUp!()
    await turn()
    expect(said.filter((one) => typeof one === 'object' && one !== null && 'seq' in one)).toEqual([{ seq: 1, frame: { kind: 'tell', to: 'x', event: { said: 'first' } } }])
    expect(times).toBe(1)
  })
})

describe('what carries a link taking no message longer than it says', () => {
  /** One end in memory that takes no message longer than `most`, noting each it is handed and whether it was closed. */
  const limited = (most: number) => {
    const [left, right] = memoryPair()
    const texts: string[] = []
    const noted = { closed: 0 }
    const narrow: Transport = { ...left, most, send: (message) => { texts.push(message as string); left.send(message) }, close: () => { noted.closed++; left.close() } }
    return { narrow, right, texts, noted }
  }
  const bytes = (text: string): number => new TextEncoder().encode(text).length
  const bound = { frame: 1024 }
  /** Frames past one byte a character, so that it is bytes the texts are cut by. */
  const frames = (count: number): Frame[] => Array.from({ length: count }, (_, at) => tell(`✓é ${'x'.repeat(100 + at)}`))

  it('is handed a turn\'s frames as more than one text, none longer, and they arrive in order', async () => {
    const { narrow, right, texts } = limited(2400)
    const a = dial(narrow, { bound })
    const heard: Frame[] = []
    const ended: Ending[] = []
    const b = listen(right, { bound })
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    const sent = frames(40)
    for (const frame of sent) a.send(frame, { cause: 'é' })
    a.close('ended')
    await turn()
    expect(heard).toEqual(sent)
    expect(ended).toEqual([{ why: 'goodbye', bye: 'ended' }])
    expect(texts.length).toBeGreaterThan(1)
    expect(Math.max(...texts.map(bytes))).toBeLessThanOrEqual(2400)
    // The hello is first, in the first, and the goodbye last, in the last.
    expect((JSON.parse(texts[0]!) as unknown[])[0]).toEqual({ ...saidHello, most: 2400 })
    expect((JSON.parse(texts.at(-1)!) as unknown[]).at(-1)).toEqual({ bye: 'ended' })
  })

  it('is handed nothing longer, and nothing cut sooner than it had to be, whatever length it takes', () => {
    const sent = frames(12)
    for (let most = LEAST; most <= LEAST + 300; most++) {
      const texts: string[] = []
      const turns: Array<() => void> = []
      const a = dial({ most, send: (message) => { texts.push(message as string) }, onData: () => {}, onClose: () => {}, close: () => {} }, { bound, later: (run) => { turns.push(run) } })
      for (const frame of sent) a.send(frame, { cause: '✓' })
      for (const run of turns) run()
      const crossed = texts.flatMap((text) => JSON.parse(text) as Array<{ frame?: Frame }>)
      expect([most, crossed.slice(1).map((one) => one.frame)]).toEqual([most, sent])
      expect([most, Math.max(...texts.map(bytes)) <= most]).toEqual([most, true])
      // As few as it takes: no two that follow one another would have fitted in one.
      for (let at = 1; at < texts.length; at++) expect([most, bytes(texts[at - 1]!) + bytes(texts[at]!) - 1 > most]).toEqual([most, true])
    }
  })

  it('is handed one text for a turn that fits in one', async () => {
    const { narrow, texts } = limited(2400)
    const a = dial(narrow, { bound })
    a.send(tell(1))
    a.send(tell(2))
    await turn()
    expect(texts).toHaveLength(1)
  })

  it('is handed what was kept in as many texts as it takes, on a connection that comes back', async () => {
    const a = listen(undefined, { bound })
    // Met on a connection the other end never says it took anything on: everything sent is kept.
    const [first, there] = memoryPair()
    const said: Array<{ session: string }> = []
    first.onData((text) => { said.push(...JSON.parse(text as string) as Array<{ session: string }>) })
    a.carry(there)
    first.send(hello)
    await turn()
    const sent = frames(40)
    for (const frame of sent) a.send(frame)
    await turn()
    expect(a.kept()).toBe(40)
    const { narrow, right, texts } = limited(2400)
    a.carry(narrow)
    right.send(wire({ ...HELLO, resumes: said[0]!.session }))
    await turn()
    expect(texts.length).toBeGreaterThan(2)
    expect(Math.max(...texts.map(bytes))).toBeLessThanOrEqual(2400)
    const crossed = texts.flatMap((text) => JSON.parse(text) as Array<{ seq?: number; frame?: Frame }>).filter((one) => one.seq !== undefined)
    expect(crossed.map((one) => one.seq)).toEqual(sent.map((_, at) => at + 1))
    expect(crossed.map((one) => one.frame)).toEqual(sent)
  })

  it('does not carry a link at all when it takes no message as long as any link needs: found as it is handed over, and closed', () => {
    // Whatever a frame may be, and however long a part: what is sent is cut to what carries it.
    for (const options of [{ bound }, {}, { part: 64 }]) expect(() => dial(limited(LEAST).narrow, options)).not.toThrow()
    const once = limited(LEAST - 1)
    expect(() => dial(once.narrow, { bound })).toThrow(RangeError)
    expect(once.noted.closed).toBe(1)
    // Handed to a link, and handed to what accepts connections.
    const a = listen(undefined, { bound })
    const handed = limited(LEAST - 1)
    expect(() => a.carry(handed.narrow)).toThrow(RangeError)
    expect(handed.noted.closed).toBe(1)
    const arriving = limited(LEAST - 1)
    expect(() => only(accept(() => {}, { bound }))(arriving.narrow)).toThrow(RangeError)
    expect(arriving.noted.closed).toBe(1)
  })

  it('ends the link too narrow, having closed it, where a link opens it for itself: the first', () => {
    const waits: number[] = []
    const thrown: unknown[] = []
    const endings: Ending[] = []
    let opens = 0
    const opening = limited(LEAST - 1)
    const link = dial(() => { opens++; return opening.narrow }, { bound, reopen: { clock: { after: (ms) => { waits.push(ms); return () => {} } } }, thrown: (error) => { thrown.push(error) } })
    link.onEnd((ending) => { endings.push(ending) })
    expect(opens).toBe(1)
    expect(opening.noted.closed).toBe(1)
    expect(endings).toEqual([{ why: 'too narrow', most: LEAST - 1, needs: LEAST }])
    expect(waits).toEqual([])
    expect(thrown).toEqual([])
  })

  it('ends too narrow rather than retrying when an opened transport reports NaN most', () => {
    const waits: number[] = []
    const thrown: unknown[] = []
    const endings: Ending[] = []
    let opens = 0
    const opening = limited(Number.NaN)
    const link = dial(() => { opens++; return opening.narrow }, { bound, reopen: { clock: { after: (ms) => { waits.push(ms); return () => {} } } }, thrown: (error) => { thrown.push(error) } })
    link.onEnd((ending) => { endings.push(ending) })
    expect(opens).toBe(1)
    expect(opening.noted.closed).toBe(1)
    expect(endings).toEqual([{ why: 'too narrow', most: Number.NaN, needs: LEAST }])
    expect(waits).toEqual([])
    expect(thrown).toEqual([])
  })

  it('ends the link too narrow, having closed it, where a link opens it for itself: a later one', () => {
    const waits: Array<{ ms: number; run(): void }> = []
    const thrown: unknown[] = []
    const endings: Ending[] = []
    let narrow = false
    const opened: Array<ReturnType<typeof limited>> = []
    const link = dial(() => { const end = limited(narrow ? LEAST - 1 : LEAST); opened.push(end); return end.narrow }, { bound, reopen: { clock: { after: (ms, run) => { waits.push({ ms, run }); return () => {} } } }, thrown: (error) => { thrown.push(error) } })
    link.onEnd((ending) => { endings.push(ending) })
    narrow = true
    opened[0]!.narrow.close()
    opened[0]!.right.close()
    waits.at(-1)!.run()
    expect(opened).toHaveLength(2)
    expect(opened[1]!.noted.closed).toBe(1)
    expect(endings).toEqual([{ why: 'too narrow', most: LEAST - 1, needs: LEAST }])
    expect(waits.map((wait) => wait.ms)).toEqual([100])
    expect(thrown).toEqual([])
  })

  it('closes one too narrow that is opened as the link is closed, and ends as it was closed', () => {
    const waits: Array<() => void> = []
    const endings: Ending[] = []
    const opened: Array<ReturnType<typeof limited>> = []
    let closing = false
    const link = dial(() => {
      if (closing) link.close()
      const end = limited(closing ? LEAST - 1 : LEAST)
      opened.push(end)
      return end.narrow
    }, { bound, reopen: { clock: { after: (_, run) => { waits.push(run); return () => {} } } } })
    link.onEnd((ending) => { endings.push(ending) })
    closing = true
    opened[0]!.narrow.close()
    opened[0]!.right.close()
    waits.at(-1)!()
    expect(opened[1]!.noted.closed).toBe(1)
    expect(endings).toEqual([{ why: 'closed' }])
  })

  it('is asked through what accepts connections, as is how much it has not written', async () => {
    const made: Array<ReturnType<typeof dial>> = []
    const take = only(accept((one) => { made.push(one) }, { bound: { ...bound, kept: { frames: 1000, size: 100_000 } } }))
    const { narrow, right, texts } = limited(2400)
    let unwritten = 0
    take({ ...narrow, waiting: () => unwritten })
    const heard: Frame[] = []
    dial(right, { bound }).onFrame((frame) => { heard.push(frame) })
    await turn()
    const sent = frames(40)
    for (const frame of sent) made[0]!.send(frame)
    await turn()
    expect(heard).toEqual(sent)
    expect(Math.max(...texts.map(bytes))).toBeLessThanOrEqual(2400)
    unwritten = 500_000
    made[0]!.send(tell('waits'))
    expect(made[0]!.waiting()).toBe(1)
  })
})

describe('the longest message an end takes', () => {
  const bound = { frame: 1024 }
  const bytes = (text: string): number => new TextEncoder().encode(text).length
  const frames = (count: number): Frame[] => Array.from({ length: count }, (_, at) => tell(`✓é ${'x'.repeat(100 + at)}`))
  /** A link on a transport that takes any length, facing a bare end, with each text the link sends. */
  const facingBare = () => {
    const [bare, right] = memoryPair()
    const texts: string[] = []
    bare.onData((text) => { texts.push(text as string) })
    return { bare, right, texts }
  }

  it('is said in its hello, where what carries it has one, and not where it has none', async () => {
    const { right, texts } = facingBare()
    dial({ ...right, most: 5000 }, { bound })
    const plain = facingBare()
    dial(plain.right, { bound })
    await turn()
    expect(JSON.parse(texts[0]!)).toEqual([{ ...saidHello, most: 5000 }])
    expect(JSON.parse(plain.texts[0]!)).toEqual([saidHello])
  })

  it('is kept to by the other end, once it has said so: a batch is cut to the shorter of what the two take', async () => {
    const { bare, right, texts } = facingBare()
    const a = dial({ ...right, most: 5000 }, { bound })
    bare.send(wire({ ...HELLO, most: 2400 }))
    await turn()
    const sent = frames(40)
    for (const frame of sent) a.send(frame)
    await turn()
    const after = texts.slice(1)
    expect(after.length).toBeGreaterThan(1)
    expect(Math.max(...after.map(bytes))).toBeLessThanOrEqual(2400)
    for (let at = 1; at < after.length; at++) expect(bytes(after[at - 1]!) + bytes(after[at]!) - 1).toBeGreaterThan(2400)
    expect(after.flatMap((text) => JSON.parse(text) as Array<{ frame: Frame }>).map((one) => one.frame)).toEqual(sent)
    // And to its own, where that is the shorter.
    const other = facingBare()
    const b = dial({ ...other.right, most: 2400 }, { bound })
    other.bare.send(wire({ ...HELLO, most: 5000 }))
    await turn()
    for (const frame of sent) b.send(frame)
    await turn()
    expect(Math.max(...other.texts.map(bytes))).toBeLessThanOrEqual(2400)
  })

  it('ends the link of an end that opened the connection, saying both, when it is less than a frame that end may send', async () => {
    for (const [most, ending] of [[LEAST, []], [LEAST - 1, [{ why: 'too narrow', most: LEAST - 1, needs: LEAST }]]] as const) {
      const { bare, right, texts } = facingBare()
      const a = dial(right, { bound })
      const ended: Ending[] = []
      a.onEnd((end) => { ended.push(end) })
      bare.send(wire({ ...HELLO, most }))
      await turn()
      expect([most, ended]).toEqual([most, ending])
      // The other end is told, so that it does not wait.
      expect([most, texts.flatMap((text) => JSON.parse(text) as unknown[]).some((said) => typeof said === 'object' && said !== null && 'lost' in said)]).toEqual([most, ending.length > 0])
    }
  })

  it('is not a hello at all when it is not a length', async () => {
    for (const most of [0, -1, 1.5, '1400', null]) {
      const { bare, right } = facingBare()
      const ended: Ending[] = []
      dial(right, { bound }).onEnd((end) => { ended.push(end) })
      const text = wire({ ...HELLO, most })
      bare.send(text)
      await turn()
      expect([most, ended]).toEqual([most, [{ why: 'not a frame', size: text.length }]])
    }
  })
})

describe('closing', () => {
  it('sends what waited for room before it closes, in order, and a goodbye last', async () => {
    const [left, right] = memoryPair()
    const a = dial(left, { bound: { kept: { frames: 1, size: 1 << 20 } } })
    const b = listen(right)
    const heard: Frame[] = []
    const ended: Ending[] = []
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    for (const event of [1, 2, 3]) a.send(tell(event))
    expect(a.waiting()).toBe(2)
    a.close('ended')
    await turn()
    expect(told(heard)).toEqual([1, 2, 3])
    expect(ended).toEqual([{ why: 'goodbye', bye: 'ended' }])
  })

  it('sends what waited to meet the other end, from an end that has never met anybody, and a goodbye last', async () => {
    const [bare, right] = memoryPair()
    const texts: unknown[] = []
    bare.onData((text) => { texts.push(JSON.parse(text as string)) })
    // A link that can come back numbers nothing until the other end has said hello.
    const a = listen()
    a.carry(right)
    for (const event of [1, 2]) a.send(tell(event))
    expect(a.waiting()).toBe(2)
    a.close('ended')
    await turn()
    expect(texts).toEqual([[saidHello, { seq: 1, frame: tell(1) }, { seq: 2, frame: tell(2) }, { bye: 'ended' }]])
  })

  it('is taken whole by what accepts connections: a window that says something and closes at once is heard', async () => {
    const heard: Frame[] = []
    const ended: Ending[] = []
    const take = only(accept((one) => { one.onFrame((frame) => { heard.push(frame) }); one.onEnd((ending) => { ended.push(ending) }) }))
    const [left, right] = memoryPair()
    take(right)
    const window = dial(left)
    window.send(tell('all it had to say'))
    window.close('ended')
    await turn()
    expect(told(heard)).toEqual(['all it had to say'])
    expect(ended).toEqual([{ why: 'goodbye', bye: 'ended' }])
  })

  it('says nothing, a goodbye included, and lets go of what waited, on a connection where an end it met before has not been met again', async () => {
    const a = listen()
    const [first, there] = memoryPair()
    a.carry(there)
    first.send(hello)
    await turn()
    first.close()
    await turn()
    const [bare, right] = memoryPair()
    const texts: unknown[] = []
    let closed = 0
    bare.onData((text) => { texts.push(JSON.parse(text as string)) })
    bare.onClose(() => { closed++ })
    a.carry(right)
    a.send(tell('waits to meet again'))
    a.close('ended')
    await turn()
    // Whoever is there has not said who it is: it is told nothing of the session, and the connection is closed.
    expect([texts, closed]).toEqual([[], 1])
  })
})

describe('a transport that throws where it is handed something to send', () => {
  it('is a connection that has gone: the link ends closed, when it is the only one it has', async () => {
    let closed = 0
    const thrown: unknown[] = []
    const a = dial({ send: () => { throw new Error('cannot send') }, onData: () => {}, onClose: () => {}, close: () => { closed++ } }, { thrown: (error) => { thrown.push(error) } })
    const ended: Ending[] = []
    a.onEnd((ending) => { ended.push(ending) })
    a.send(tell(1))
    await turn()
    expect(ended).toEqual([{ why: 'closed' }])
    expect(closed).toBe(1)
    // None of the transports here throws: what one did is handed on.
    expect(thrown).toEqual([new Error('cannot send')])
  })

  it('is a connection that has gone: what it was handed is sent again on the next, once, in order', async () => {
    const b = listen()
    const heard: Frame[] = []
    b.onFrame((frame) => { heard.push(frame) })
    let failing = false
    let opened = 0
    const closed: number[] = []
    const a = dial(() => {
      const [left, right] = memoryPair()
      const at = opened++
      b.carry(right)
      return { ...left, send: (message) => { if (failing) { failing = false; throw new Error('cannot send') } left.send(message) }, close: () => { closed.push(at); left.close() } }
    // Opened again a turn after it is asked, however long was asked for.
    }, { reopen: { clock: { after: (_, run) => { let off = false; setImmediate(() => { if (!off) run() }); return () => { off = true } } } }, thrown: (error) => { thrown.push(error) } })
    const thrown: unknown[] = []
    const ended: Ending[] = []
    a.onEnd((ending) => { ended.push(ending) })
    try {
      a.send(tell(1))
      await turn()
      expect(told(heard)).toEqual([1])
      failing = true
      a.send(tell(2))
      a.send(tell(3))
      for (let turns = 0; turns < 3; turns++) await turn()
      a.send(tell(4))
      await turn()
      expect(told(heard)).toEqual([1, 2, 3, 4])
      expect([opened, closed, ended]).toEqual([2, [0], []])
      expect(a.kept()).toBe(0)
      expect(thrown).toEqual([new Error('cannot send')])
    } finally { a.close() }
  })
})

describe('how many bytes a text is', () => {
  it('is what it is as UTF-8, whatever it holds', () => {
    for (const text of ['', 'plain', 'é', '✓', '𝄞', 'a𝄞b✓cé', '\ud800', '\udc00', '\ud800x', '\udc00\ud800', '𝄞\ud834', '߿ࠀ￿']) {
      expect([text, bytesOf(text)]).toEqual([text, new TextEncoder().encode(text).length])
    }
  })
})

describe('a WebSocket that is still opening', () => {
  it('says what waits for it to open in bytes, clears it on close, and does not send on a late open', () => {
    let onOpen: (() => void) | undefined
    const sent: Array<string | Uint8Array> = []
    const ws = {
      readyState: 0,
      bufferedAmount: 3,
      binaryType: '',
      send: (data: string | Uint8Array) => { sent.push(data) },
      close: () => { ws.readyState = 3 },
      addEventListener: (type: string, listener: (...args: never[]) => void) => { if (type === 'open') onOpen = listener as () => void },
    }
    const carried = socket(ws)
    carried.send('✓✓')
    carried.send(new Uint8Array(4))
    expect(carried.waiting!()).toBe(3 + 6 + 4)
    carried.close()
    expect(carried.waiting!()).toBe(3)
    onOpen?.()
    expect(sent).toEqual([])
  })

  it('refuses a most that is not a positive whole number of bytes', () => {
    const ws = { readyState: 1, bufferedAmount: 0, binaryType: '', send: () => {}, close: () => {}, addEventListener: () => {} }
    for (const most of [0, -1, 1.5, NaN, Infinity]) {
      expect(() => socket(ws, { most })).toThrow(RangeError)
    }
  })
})

describe('a message port', () => {
  it('takes cross-realm bytes and closes its port when the other end sends null', () => {
    let onMessage: ((event: { data: unknown }) => void) | undefined
    let closed = 0
    const fakePort = {
      postMessage: () => {},
      close: () => { closed++ },
      addEventListener: (type: string, listener: (event: { data: unknown }) => void) => { if (type === 'message') onMessage = listener },
    }
    const transport = port(fakePort as never)
    const heard: Message[] = []
    let transportClosed = 0
    transport.onData((message) => { heard.push(message) })
    transport.onClose(() => { transportClosed++ })
    const foreign = vm.runInNewContext('new Uint8Array([1, 2, 3])') as Uint8Array
    expect(foreign instanceof Uint8Array).toBe(false)
    onMessage!({ data: foreign })
    expect(heard).toHaveLength(1)
    expect(heard[0]).toBeInstanceOf(Uint8Array)
    expect(Array.from(heard[0] as Uint8Array)).toEqual([1, 2, 3])
    onMessage!({ data: null })
    expect([transportClosed, closed]).toEqual([1, 1])
  })
})

describe('what is not a frame on the wire', () => {
  it('ends the link as not a frame when seq is zero, negative, fractional or NaN', async () => {
    for (const seq of [0, -1, 1.5]) {
      const { bare, heard, ended } = facing()
      const text = wire({ seq, frame: tell('bad seq') })
      bare.send(hello)
      bare.send(text)
      await turn()
      expect([seq, heard, ended]).toEqual([seq, [], [{ why: 'not a frame', size: text.length }]])
    }
    // NaN cannot be represented in JSON, so test it through msgpack.
    const [bare, right] = memoryPair()
    const ended: Ending[] = []
    listen(right, { codec: msgpack }).onEnd((ending) => { ended.push(ending) })
    bare.send(msgpack.list([msgpack.encode(HELLO)]))
    const bad = msgpack.list([msgpack.encode({ seq: NaN, frame: tell('nan') })])
    bare.send(bad)
    await turn()
    expect(ended).toEqual([{ why: 'not a frame', size: (bad as Uint8Array).byteLength }])
  })

  it('ends the link as not a frame when a frame or a failure is an array carrying those fields', async () => {
    const arrayFrame = Object.assign([], { kind: 'tell', to: 'x', event: 1 })
    const arrayFailure = { kind: 'over', id: 1, failure: Object.assign([], { kind: 'gone', message: 'no' }) }
    for (const frame of [arrayFrame, arrayFailure]) {
      const [bare, right] = memoryPair()
      const heard: Frame[] = []
      const ended: Ending[] = []
      const codec = {
        ...json,
        decode: (message: Message) => (message === 'BAD' ? [{ seq: 1, frame }] : json.decode(message)),
      }
      const b = listen(right, { codec })
      b.onFrame((one) => { heard.push(one) })
      b.onEnd((ending) => { ended.push(ending) })
      bare.send(hello)
      bare.send('BAD')
      await turn()
      expect([heard, ended]).toEqual([[], [{ why: 'not a frame', size: 3 }]])
    }
  })

  it('ends out of order when an out-of-order whole frame arrives while parts are arriving', async () => {
    const { bare, ended } = facing()
    bare.send(hello)
    bare.send(wire({ seq: 1, part: 0, of: 2, data: '{"kind":' }))
    bare.send(wire({ seq: 5, frame: tell('out of order') }))
    await turn()
    expect(ended).toEqual([{ why: 'out of order', expected: 2, got: 5 }])
  })

  it('ends as not a frame when a frame mixes text and byte parts', async () => {
    const [bare, right] = memoryPair()
    const ended: Ending[] = []
    listen(right, { codec: msgpack }).onEnd((ending) => { ended.push(ending) })
    bare.send(msgpack.list([msgpack.encode(HELLO)]))
    bare.send(msgpack.list([msgpack.encode({ seq: 1, part: 0, of: 3, data: new Uint8Array([1, 2]) })]))
    const mixed = msgpack.list([msgpack.encode({ seq: 2, part: 1, of: 3, data: 'text' })])
    bare.send(mixed)
    await turn()
    expect(ended).toEqual([{ why: 'not a frame', size: (mixed as Uint8Array).byteLength }])
  })

  it('ends as not a frame when bytes on a JSON link hold invalid UTF-8 inside a string', async () => {
    const { bare, heard, ended } = facing()
    bare.send(hello)
    const enc = (s: string) => new TextEncoder().encode(s)
    const invalid = new Uint8Array([...enc('[{"seq":1,"frame":{"kind":"tell","to":"x","event":"'), 0xff, ...enc('"}}]')])
    bare.send(invalid)
    await turn()
    expect(heard).toEqual([])
    expect(ended).toEqual([{ why: 'not a frame', size: invalid.byteLength }])
  })

  it('enforces inbound bound.frame and cause limit on whole frames while allowing multi-frame batches whose total exceeds bound.frame', async () => {
    const [bare, right] = memoryPair()
    const heard: Frame[] = []
    const ended: Ending[] = []
    const b = listen(right, { bound: { frame: 1024 } })
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    bare.send(hello)
    // A multi-frame batch of 10 valid 200-byte frames exceeds 1024 bytes total, and must be accepted.
    const batch = Array.from({ length: 10 }, (_, i) => ({ seq: i + 1, frame: tell('x'.repeat(200)) }))
    const batchText = JSON.stringify(batch)
    expect(batchText.length).toBeGreaterThan(2000)
    bare.send(batchText)
    await turn()
    expect(heard).toHaveLength(10)
    expect(ended).toEqual([])
    // A single whole frame exceeding bound.frame is rejected as not a frame.
    const oversized = wire({ seq: 11, frame: tell('y'.repeat(1500)) })
    bare.send(oversized)
    await turn()
    expect(heard).toHaveLength(10)
    expect(ended).toEqual([{ why: 'not a frame', size: oversized.length }])

    // An inbound cause > 1024 bytes is rejected as not a frame.
    const { bare: bareCause, ended: endedCause } = facing()
    bareCause.send(hello)
    const badCause = wire({ seq: 1, frame: tell('ok'), cause: 'c'.repeat(1025) })
    bareCause.send(badCause)
    await turn()
    expect(endedCause).toEqual([{ why: 'not a frame', size: badCause.length }])
  })

  it('rejects duplicate hellos mid-stream, mixed-key envelopes, and non-integer link versions as not a frame', async () => {
    for (const bad of [
      wire(HELLO),
      wire({ seq: 1, frame: tell('ok'), here: 0 }),
      wire({ there: 1, extra: true }),
      wire({ taken: 0, extra: true }),
    ]) {
      const { bare, heard, ended } = facing()
      bare.send(hello)
      bare.send(bad)
      await turn()
      expect([bad, heard, ended]).toEqual([bad, [], [{ why: 'not a frame', size: bad.length }]])
    }
    // Non-positive or non-integer link versions are not a frame (not a version mismatch).
    for (const badVersion of [0, -1, 1.5]) {
      const { bare, ended } = facing()
      const text = wire({ link: badVersion, session: 'x', taken: 0 })
      bare.send(text)
      await turn()
      expect([badVersion, ended]).toEqual([badVersion, [{ why: 'not a frame', size: text.length }]])
    }
    // Refuses oversized raw blobs before codec.decode runs.
    let decoded = 0
    const countingCodec = { ...json, decode: (m: Message) => { decoded++; return json.decode(m) } }
    const [bareRaw, rightRaw] = memoryPair()
    const endedRaw: Ending[] = []
    listen(rightRaw, { codec: countingCodec, bound: { frame: 1024 } }).onEnd((ending) => { endedRaw.push(ending) })
    bareRaw.send(hello)
    await turn()
    decoded = 0
    const huge = 'x'.repeat(17 * 1024 * 1024)
    bareRaw.send(huge)
    await turn()
    expect(decoded).toBe(0)
    expect(endedRaw).toEqual([{ why: 'not a frame', size: huge.length }])
  })

  it('validates outbound frame shape and cause type locally so bad calls never poison the wire', async () => {
    const [left, right] = memoryPair()
    const a = dial(left)
    const heard: Frame[] = []
    const ended: Ending[] = []
    const b = listen(right)
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    expect(() => a.send({ kind: 'ask', id: 0, to: 'x', name: 'A', args: null })).toThrow(TypeError)
    expect(() => a.send({ kind: 'tell', to: 123 as never, event: 1 })).toThrow(TypeError)
    expect(() => a.send(tell(1), { cause: 123 as never })).toThrow(TypeError)
    a.send(tell('clean'))
    await turn()
    expect(heard).toEqual([tell('clean')])
    expect(ended).toEqual([])
  })
})

describe('options a link is set with', () => {
  it('refuses invalid bounds, non-finite timings, and oversized codecs upfront in dial and accept, while allowing Infinity for bounds', () => {
    const clock = { after: () => () => {} }
    for (const options of [
      { part: NaN },
      { part: 16.5 },
      { part: Number.MAX_SAFE_INTEGER + 1 },
      { bound: { frame: NaN } },
      { bound: { frame: 1024.5 } },
      { bound: { kept: { frames: 0, size: 1024 } } },
      { bound: { kept: { frames: 1.5, size: 1024 } } },
      { bound: { kept: { frames: 1, size: 0 } } },
      { bound: { kept: { frames: 1, size: 10.5 } } },
      { bound: { waiting: { frames: -1, size: 1024 } } },
      { bound: { waiting: { frames: 0.5, size: 1024 } } },
      { bound: { waiting: { frames: 1, size: NaN } } },
      { bound: { waiting: { frames: 1, size: 2.5 } } },
      { there: { window: 0, clock } },
      { there: { window: NaN, clock } },
      { there: { window: Infinity, clock } },
      { reopen: { clock, first: -1 } },
      { reopen: { clock, first: Infinity } },
      { reopen: { clock, most: NaN } },
      { reopen: { clock, most: Infinity } },
    ]) {
      expect(() => dial(memoryPair()[0], options)).toThrow(RangeError)
      expect(() => accept(() => {}, options)).toThrow(RangeError)
    }
    // Infinity is accepted for size and frame bounds as no bound.
    for (const options of [
      { part: Infinity },
      { bound: { frame: Infinity } },
      { bound: { kept: { frames: Infinity, size: Infinity } } },
      { bound: { waiting: { frames: Infinity, size: Infinity } } },
    ]) {
      expect(() => dial(memoryPair()[0], options)).not.toThrow()
      expect(() => accept(() => {}, options)).not.toThrow()
    }
    const wordy = { ...json, record: (fields: ReadonlyArray<readonly [string, Message]>) => json.record(fields.map(([name, value]) => [name === 'seq' ? 'sequence' : name, value])) }
    expect(() => accept(() => {}, { codec: wordy })).toThrow(TypeError)
  })
})

describe('what arrives as a connection is carried', () => {
  it('takes buffered data before a close that fired during registration', () => {
    const b = listen()
    const heard: Frame[] = []
    const ended: Ending[] = []
    b.onFrame((frame) => { heard.push(frame) })
    b.onEnd((ending) => { ended.push(ending) })
    // A transport that already closed before carry, while still holding buffered data to hand over on onData.
    const alreadyClosed: Transport = {
      send: () => {},
      onClose: (then) => { then() },
      onData: (hear) => { hear(wire(HELLO, { seq: 1, frame: tell('before close') })) },
      close: () => {},
    }
    b.carry(alreadyClosed)
    expect(heard).toEqual([tell('before close')])
    expect(ended).toEqual([])
    // The buffered close was delivered after the buffered data, so the connection is no longer active.
    b.send(tell('after'))
    expect(b.waiting()).toBe(1)
  })

  it('hears data and close delivered synchronously when later flushes inside carry', () => {
    let onData: ((message: Message) => void) | undefined
    let onClose: (() => void) | undefined
    let repliedSync = false
    const ended: Ending[] = []
    const syncTransport: Transport = {
      send: () => {
        if (repliedSync) return
        repliedSync = true
        onData?.(wire(HELLO, { seq: 1, frame: tell('sync reply') }))
        onClose?.()
      },
      onData: (h) => { onData = h },
      onClose: (c) => { onClose = c },
      close: () => {},
    }
    const a = dial(syncTransport, { later: (run) => run() })
    a.onEnd((ending) => { ended.push(ending) })
    const b = listen(undefined, { later: (run) => run() })
    const bHeard: Frame[] = []
    const bEnded: Ending[] = []
    b.onFrame((frame) => { bHeard.push(frame) })
    b.onEnd((ending) => { bEnded.push(ending) })
    let d: ((message: Message) => void) | undefined
    let replied = false
    const syncReply: Transport = {
      send: () => { if (!replied) { replied = true; d?.(wire({ seq: 1, frame: tell('after hello') })) } },
      onData: (h) => { d = h },
      onClose: () => {},
      close: () => {},
    }
    b.carry(syncReply)
    d!(hello)
    expect(bHeard).toEqual([tell('after hello')])
    expect(bEnded).toEqual([])
    expect(ended).toEqual([{ why: 'closed' }])

    // Buffered data delivered during onData registration is delivered strictly before data triggered synchronously during carry flush.
    const b2 = listen(undefined, { later: (run) => run() })
    const b2Order: unknown[] = []
    const b2Ended: Ending[] = []
    b2.onFrame((f) => { if (f.kind === 'tell') b2Order.push(f.event) })
    b2.onEnd((e) => { b2Ended.push(e) })
    let onData2: ((message: Message) => void) | undefined
    let sent2 = false
    b2.carry({
      send: () => { if (!sent2) { sent2 = true; onData2?.(wire({ seq: 2, frame: tell('second') })) } },
      onData: (h) => { onData2 = h; h(wire(HELLO, { seq: 1, frame: tell('first') })) },
      onClose: () => {},
      close: () => {},
    })
    expect(b2Order).toEqual(['first', 'second'])
    expect(b2Ended).toEqual([])
  })
})

describe('Symbol.dispose (using)', () => {
  it('closes a dialed Link, Listener, Accepting, and accepted Link on scope exit, idempotently', async () => {
    // Link (dial) + idempotency when already closed
    const [left, right] = memoryPair()
    const endedA: Ending[] = []
    const endedB: Ending[] = []
    const b = listen(right)
    b.onEnd((ending) => { endedB.push(ending) })
    {
      using a = dial(left)
      a.onEnd((ending) => { endedA.push(ending) })
      a.send(tell('before dispose'))
    }
    await turn()
    expect(endedA).toEqual([{ why: 'closed' }])
    expect(endedB).toEqual([{ why: 'closed' }])

    // Calling close() before scope exit and calling [Symbol.dispose]() twice never throws
    const [l2, r2] = memoryPair()
    listen(r2)
    let disposedTwice = 0
    {
      using a2 = dial(l2)
      a2.onEnd(() => { disposedTwice++ })
      a2.close()
      a2[Symbol.dispose]()
    }
    expect(disposedTwice).toBe(1)

    // Listener (listen())
    const endedListener: Ending[] = []
    {
      using listener = listen()
      listener.onEnd((ending) => { endedListener.push(ending) })
      listener[Symbol.dispose]()
    }
    expect(endedListener).toEqual([{ why: 'closed' }])

    // Accepting (accept()) + Link handed to onLink (verifies Symbol.dispose survives rest destructuring)
    const [l3, r3] = memoryPair()
    const [l4, r4] = memoryPair()
    const acceptedEnded: Ending[] = []
    const clientEnded: Ending[] = []
    const c1 = dial(l3)
    const c2 = dial(l4)
    c1.onEnd((ending) => { clientEnded.push(ending) })
    c2.onEnd((ending) => { clientEnded.push(ending) })
    let acceptedLink: Link | undefined
    {
      using accepting = accept<string>((link, owner) => {
        link.onEnd((ending) => { acceptedEnded.push(ending) })
        if (owner === 'first') acceptedLink = link
      })
      accepting.take(r3, 'first')
      accepting.take(r4, 'second')
      await turn()
      expect(acceptedLink).toBeDefined()
      // Dispose the first accepted Link directly via Symbol.dispose
      acceptedLink![Symbol.dispose]()
      acceptedLink![Symbol.dispose]()
      expect(acceptedEnded).toEqual([{ why: 'closed' }])
      // Scope exit disposes Accepting, closing the second session too
    }
    await turn()
    expect(acceptedEnded).toEqual([{ why: 'closed' }, { why: 'closed' }])
    expect(clientEnded).toEqual([{ why: 'closed' }, { why: 'closed' }])
  })

  it('closes an async-closing accepted transport at most once across link close and accepting dispose', async () => {
    const [clientEnd, rawServerEnd] = memoryPair()
    let underlyingCloses = 0
    let pendingServerClose: (() => void) | undefined
    const asyncServerEnd: import('../src/index.ts').Transport = {
      send: (m) => rawServerEnd.send(m),
      onData: (cb) => rawServerEnd.onData(cb),
      onClose: (cb) => { pendingServerClose = cb },
      close: () => { underlyingCloses++ },
    }
    let acceptedLink: Link | undefined
    {
      using accepting = accept<string>((link) => { acceptedLink = link })
      const client = dial(clientEnd)
      accepting.take(asyncServerEnd, 'owner-1')
      await turn()
      expect(acceptedLink).toBeDefined()
      // Link closes relay on async-closing transport (onClose has NOT fired yet)
      acceptedLink![Symbol.dispose]()
      // Accepting now disposes (running shut()) before transport.onClose fires
      accepting[Symbol.dispose]()
      pendingServerClose?.()
      client.close()
    }
    expect(underlyingCloses).toBe(1)
  })
})

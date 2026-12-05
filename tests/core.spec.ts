// What an end does, with nothing done, run from every state two ends can reach: no schedule, no transports and no
// clocks, only the core stepped by hand and a network that is values. Each state is looked at once, however many
// orders lead to it, and held to what a queue each way would have done.
import { describe, expect, it } from 'vitest'
import { around, core, LEAST, narrowest, ready, setup, start, type Effect, type Event, type State } from '../src/core.ts'
import { json, sizeOf } from '../src/codec.ts'
import { msgpack } from './support/msgpack.ts'
import { space, type Act, type Script } from './support/space.ts'

const sends = (by: 'a' | 'b', count: number): Act[] => Array.from({ length: count }, () => ({ does: 'send', by }))
const drop: Act = { does: 'drop' }
const half: Act = { does: 'drop', half: true }

describe('every state two ends can reach', () => {
  const scripts: ReadonlyArray<readonly [string, Script]> = [
    ['on one connection, both send', { kind: 'once', lanes: [sends('a', 2), sends('b', 2)] }],
    ['on one connection, one says goodbye as the other sends', { kind: 'once', lanes: [[...sends('a', 2), { does: 'close', by: 'a', bye: 'ended' }], sends('b', 2)] }],
    ['on one connection, both close', { kind: 'once', lanes: [[...sends('a', 1), { does: 'close', by: 'a', bye: 'restarting' }], [...sends('b', 1), { does: 'close', by: 'b' }]] }],
    ['an end that opens its connections and one handed them, both send', { kind: 'opens', lanes: [sends('a', 2), sends('b', 2)] }],
    ['the connection drops as both send', { kind: 'opens', lanes: [sends('a', 1), sends('b', 1), [drop]] }],
    ['the connection drops with more sent than may be kept', { kind: 'opens', kept: 1, lanes: [sends('a', 3), sends('b', 1), [drop]] }],
    ['the first connection reaches nobody, and the next drops', { kind: 'opens', unreachable: 1, lanes: [sends('a', 1), sends('b', 1), [drop]] }],
    ['the listener restarts as both send', { kind: 'opens', lanes: [sends('a', 1), sends('b', 1), [{ does: 'restart' }]] }],
    ['the end that opens says goodbye', { kind: 'opens', lanes: [[...sends('a', 1), { does: 'close', by: 'a', bye: 'ended' }], sends('b', 1)] }],
    ['the listener says goodbye as the connection drops', { kind: 'opens', lanes: [sends('a', 1), [...sends('b', 1), { does: 'close', by: 'b', bye: 'ended' }], [drop]] }],
    ['a quiet connection is watched, and let go', { kind: 'opens', window: 100, quiet: 2, lanes: [sends('a', 1)] }],
    ['the connection goes at one end first, and the next reaches an end still on it', { kind: 'opens', lanes: [sends('a', 1), sends('b', 1), [half]] }],
    ['a watched connection goes at one end first', { kind: 'opens', window: 100, quiet: 1, lanes: [sends('a', 1), [half]] }],
    ["a view's results, more than may be kept, as the connection drops", { kind: 'opens', kept: 1, frames: 'results', lanes: [sends('a', 3), [drop]] }],
    ['a frame in parts as the connection drops', { kind: 'opens', frames: { part: 16 }, lanes: [sends('a', 1), [drop]] }],
    ['a frame longer than the connections take, as one drops', { kind: 'opens', most: LEAST, frames: { part: 2000 }, lanes: [sends('a', 1), [drop]] }],
  ]
  it.each(scripts)('%s', (_, script) => {
    const looked = space(script)
    expect(looked.states).toBeGreaterThan(100)
    expect(looked.rests).toBeGreaterThan(0)
  })

  it('says when a script is too wide to look at whole', () => {
    expect(() => space({ kind: 'opens', lanes: [sends('a', 2), sends('b', 2), [drop]], limit: 1000 })).toThrow(/More than 1000 states/)
  })
})

describe('an end that did otherwise is found', () => {
  const both: Script = { kind: 'opens', lanes: [sends('a', 2), sends('b', 1), [drop]] }
  const spoiled = (spoil: NonNullable<Script['spoil']>, script: Script = both): string => {
    try { space({ ...script, spoil }) } catch (error) { return (error as Error).message }
    return 'nothing'
  }

  it('one that hands a frame over twice', () => {
    expect(spoiled((effects) => effects.flatMap((effect): Effect[] => (effect.do === 'hand' ? [effect, effect] : [effect])))).toMatch(/was handed frame 1 of .*'s, after 1 of/)
  })

  it('one that leaves a message unsent, on a connection that never drops', () => {
    let left = false
    expect(spoiled((effects, session) => effects.filter((effect) => {
      if (session !== 'a' || effect.do !== 'write' || left || !effect.messages.some((message) => String(message).includes('"frame"'))) return true
      left = true
      return false
    }), { kind: 'once', lanes: [sends('a', 1)] })).toMatch(/at rest, b has been handed 0 of the 1 that a sent/)
  })

  it('one that sends a message twice, where it holds a frame out of turn', () => {
    expect(spoiled((effects) => effects.map((effect) => (effect.do === 'write' && effect.messages.some((message) => String(message).includes('"seq":1')) ? { ...effect, messages: [...effect.messages, ...effect.messages] } : effect))))
      .toMatch(/ended \{"why":"(out of order|not a frame)"/)
  })

  it('one that ends lost with the other still there', () => {
    expect(spoiled((effects, session): Effect[] => (session === 'a' && effects.some((effect) => effect.do === 'hand') ? [{ do: 'ended', ending: { why: 'lost' } }, ...effects] : effects)))
      .toMatch(/a ended lost, with every end still there/)
  })

  it('says what led to it', () => {
    expect(spoiled((effects) => effects.flatMap((effect): Effect[] => (effect.do === 'hand' ? [effect, effect] : [effect])))).toMatch(/after:\n(.*\n)*.*the script: \{"does":"send".*\n(.*\n)*.*a to b on \d/)
  })
})

describe('a step', () => {
  const set = setup({ role: 'dials', connections: 'one', session: 'here' })
  const other = setup({ role: 'dials', connections: 'one', session: 'there' })
  const tell = (event: string): Event => ({ is: 'send', one: ready(set, { kind: 'tell', to: 'x', event }, {}), backlog: 0 })
  /** Every step of an end that says hello, is met, sends, is sent a frame and is closed, with what each asked for. */
  const run = (): { state: State; asked: Effect[][] } => {
    const step = core(set)
    const state = start()
    const hello = other.codec.encode({ link: 1, session: 'there', taken: 0 })
    const frame = other.codec.record([['seq', '1'], ['frame', other.codec.encode({ kind: 'tell', to: 'y', event: 'in' })]])
    const events: Event[] = [
      { is: 'carry', on: 1 },
      tell('before'),
      { is: 'turn', on: 1 },
      { is: 'data', on: 1, message: other.codec.list([hello, frame, other.codec.encode({ taken: 1 })]), backlog: 0 },
      { is: 'more', backlog: 0 },
      tell('after'),
      { is: 'turn', on: 1 },
      { is: 'close', bye: 'ended' },
    ]
    return { state, asked: events.map((event) => step(state, event)) }
  }

  it('asks for the same, and leaves an end holding the same, each time it is given the same', () => {
    const [once, again] = [run(), run()]
    expect(again.asked).toEqual(once.asked)
    expect(again.state).toEqual(once.state)
  })

  it('does nothing itself: what is written, handed over and closed is only asked for', () => {
    const { asked, state } = run()
    expect(asked.map((effects) => effects.map((effect) => effect.do))).toEqual([
      ['later'],
      [],
      ['write'],
      ['later', 'hand'],
      [],
      [],
      ['write'],
      ['write', 'close', 'ended'],
    ])
    expect(asked[3]![1]).toMatchObject({ do: 'hand', frame: { kind: 'tell', to: 'y', event: 'in' } })
    expect(state.ending).toEqual({ why: 'closed' })
  })

  it('goes on from a copy of what an end holds as it would have from what was copied', () => {
    const step = core(set)
    const state = start()
    step(state, { is: 'carry', on: 1 })
    step(state, tell('one'))
    const copy = structuredClone(state)
    expect(step(copy, { is: 'turn', on: 1 })).toEqual(step(state, { is: 'turn', on: 1 }))
    expect(copy).toEqual(state)
  })

  const helloOf = (session: string, more: object = {}): string => JSON.stringify([{ link: 1, session, taken: 0, ...more }])
  const does = (effects: Effect[]): string[] => effects.map((effect) => effect.do)

  it('writes nothing when a turn ends for a connection the end has left', () => {
    const step = core(setup({ role: 'dials', connections: 'opened', session: 'here' }))
    const state = start()
    step(state, { is: 'carry', on: 1 })
    step(state, { is: 'carry', on: 2 })
    expect(does(step(state, { is: 'turn', on: 1 }))).toEqual([])
    expect(does(step(state, { is: 'turn', on: 2 }))).toEqual(['write'])
  })

  it('takes nothing more from a connection it turned away, whatever is said on it next', () => {
    const step = core(setup({ role: 'listens', connections: 'handed', session: 'here' }))
    const state = start()
    step(state, { is: 'carry', on: 1 })
    expect(does(step(state, { is: 'data', on: 1, message: '["not a hello"]', backlog: 0 }))).toEqual(['away'])
    expect(step(state, { is: 'data', on: 1, message: helloOf('there'), backlog: 0 })).toEqual([])
    expect(state.theirs).toBeUndefined()
  })

  it('takes nothing from a connection that waited and closed', () => {
    const step = core(setup({ role: 'listens', connections: 'handed', session: 'here' }))
    const state = start()
    step(state, { is: 'carry', on: 1 })
    step(state, { is: 'data', on: 1, message: helloOf('there'), backlog: 0 })
    step(state, { is: 'carry', on: 2 })
    step(state, { is: 'closed', on: 2 })
    expect(step(state, { is: 'data', on: 2, message: helloOf('there', { resumes: 'here' }), backlog: 0 })).toEqual([])
    expect(state.now?.id).toBe(1)
  })

  it('opens no connection for a clock that was called off, or while it is on one', () => {
    const step = core(setup({ role: 'dials', connections: 'opened', session: 'here' }))
    const state = start()
    step(state, { is: 'carry', on: 1 })
    // It could not be carried after all, though the end was put on it: another is to be opened, when the clock says.
    const [waits] = step(state, { is: 'unopened' })
    expect(waits).toMatchObject({ do: 'after', clock: 'reopen' })
    const timer = (waits as { timer: number }).timer
    expect(step(state, { is: 'due', timer: timer + 100 })).toEqual([])
    expect(step(state, { is: 'due', timer })).toEqual([])
    step(state, { is: 'closed', on: 1 })
    expect(step(state, { is: 'due', timer: state.reopening! + 100 })).toEqual([])
    const again = step(state, { is: 'due', timer: state.reopening! })
    expect(does(again)).toEqual(['open'])
  })

  it('ends too narrow for one opened that takes no message as long as any link needs, opening no other', () => {
    const step = core(setup({ role: 'dials', connections: 'opened', session: 'here' }))
    const state = start()
    const said = step(state, { is: 'narrow', most: LEAST - 1 })
    expect(said).toEqual([{ do: 'ended', ending: { why: 'too narrow', most: LEAST - 1, needs: LEAST } }])
    expect(state.reopening).toBeUndefined()
    expect(step(state, { is: 'narrow', most: 1 })).toEqual([])
  })

  it('says how many bytes it needs for what it keeps, where one opened is too narrow for that', () => {
    const set = setup({ role: 'dials', connections: 'opened', session: 'here' })
    const step = core(set)
    const state = start()
    step(state, { is: 'carry', on: 1 })
    step(state, { is: 'data', on: 1, message: helloOf('there'), backlog: 0 })
    const one = ready(set, { kind: 'tell', to: 'x', event: 'y'.repeat(3000) }, {})
    step(state, { is: 'send', one, backlog: 0 })
    step(state, { is: 'turn', on: 1 })
    step(state, { is: 'closed', on: 1 })
    expect(state.kept.length - state.keptHead).toBe(1)
    expect(does(step(state, { is: 'due', timer: state.reopening! }))).toEqual(['open'])
    const needs = narrowest(state)
    expect(needs).toBeGreaterThan(3000)
    expect(step(state, { is: 'narrow', most: LEAST - 1 })).toEqual([{ do: 'ended', ending: { why: 'too narrow', most: LEAST - 1, needs } }])
  })

  it('refuses a setting no end could work with', () => {
    expect(() => setup({ role: 'dials', connections: 'one', session: 'x', part: 8 })).toThrow(RangeError)
    expect(() => setup({ role: 'dials', connections: 'one', session: 'x', bound: { frame: 100 } })).toThrow(RangeError)
  })
})

describe('what is around a frame', () => {
  const codecs = [['JSON', json], ['msgpack', msgpack]] as const
  /** What a link counts on being around a thing numbered: all of the least it is carried on but a part, a cause, an origin and the batch's two. */
  const counted = LEAST - 16 - 1024 - 256 - 2

  it('is, in JSON, a first part that is private and has a cause and an origin, with three numbers as long as a count is: 112 bytes', () => {
    const count = Number.MAX_SAFE_INTEGER
    const longest = JSON.stringify({ seq: count, part: count, of: count, data: '', cause: '', origin: '', private: true })
    expect(around(json)).toBe(longest.length - 6)
    expect(around(json)).toBe(112)
    expect(counted).toBe(112)
  })

  it('is no more in msgpack, and an end is not set with a codec that puts more', () => {
    expect(around(msgpack)).toBeLessThanOrEqual(counted)
    const given = { role: 'dials', connections: 'one', session: 'a' } as const
    expect(() => setup({ ...given, codec: msgpack })).not.toThrow()
    expect(() => setup({ ...given, codec: json })).not.toThrow()
    const wordy = { ...json, record: (fields: ReadonlyArray<readonly [string, unknown]>) => json.record(fields.map(([name, value]) => [name === 'seq' ? 'sequence' : name, value as string])) }
    expect(around(wordy)).toBe(counted + 5)
    expect(() => setup({ ...given, codec: wordy })).toThrow(TypeError)
    const exact = { ...json, record: (fields: ReadonlyArray<readonly [string, unknown]>) => json.record(fields.map(([name, value]) => [name === 'seq' ? 'qes' : name, value as string])) }
    expect(() => setup({ ...given, codec: exact })).not.toThrow()
  })

  it.each(codecs)('is never more than is counted on, and nothing written is longer than is taken, whatever is sent and however far the numbering has got: %s', (_, codec) => {
    // The same cases each run: a generator with nothing of the clock in it.
    let seed = 0x2545f491
    const random = (below: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return Math.floor(seed / 2 ** 32 * below)
    }
    const letters = ['x', '"', '\\', '\u0001', '✓', '𝄞', ' ']
    const text = (most: number): string => Array.from({ length: random(most + 1) }, () => letters[random(letters.length)]).join('')
    let longest = 0
    for (let run = 0; run < 120; run++) {
      const set = setup({ role: 'dials', connections: 'one', session: 'a', codec })
      const step = core(set)
      const state = start()
      // What carries it takes the least there is, or a little more, and the other end says the same or less, or nothing.
      const most = LEAST + (random(3) ? random(3000) : 0)
      const theirs = random(3) ? LEAST + random(most - LEAST + 1) : undefined
      const takes = Math.min(most, theirs ?? Infinity)
      step(state, { is: 'carry', on: 1, most })
      step(state, { is: 'turn', on: 1 })
      step(state, { is: 'data', on: 1, message: codec.list([codec.encode({ link: 1, session: 'b', taken: 0, ...(theirs === undefined ? {} : { most: theirs }) })]), backlog: 0 })
      expect(state.ending).toBeUndefined()
      // Numbered from nothing, or from as far as numbers go: each number is then as long as one is.
      if (random(2)) state.sent = state.released = Number.MAX_SAFE_INTEGER - 100_000
      const written: number[] = []
      for (let sent = 0; sent < 3; sent++) {
        const cause = random(3) ? 'c'.repeat(random(4) ? random(1022) : 1021) : undefined
        const origin = random(3) ? { from: 's'.repeat(1 + (random(4) ? random(215) : 215)), step: random(100), opId: random(50) } : undefined
        const one = ready(set, { kind: 'tell', to: 'x', event: text(random(2) ? 40 : 4000) }, { ...(cause === undefined ? {} : { cause }), ...(origin === undefined ? {} : { origin }), ...(random(2) ? { private: true } : {}) })
        step(state, { is: 'send', one, backlog: 0 })
      }
      for (const effect of step(state, { is: 'turn', on: 1 })) if (effect.do === 'write') written.push(...effect.messages.map(sizeOf))
      expect(state.ending).toBeUndefined()
      expect(written.length).toBeGreaterThan(0)
      expect(Math.max(...written)).toBeLessThanOrEqual(takes)
      for (let at = state.keptHead; at < state.kept.length; at++) {
        const unit = state.kept[at]!
        const said = codec.decode(unit.encoded) as { frame?: unknown; data?: unknown; cause?: string; origin?: unknown }
        const held = sizeOf(codec.encode('frame' in said ? said.frame : said.data))
          + (said.cause === undefined ? 0 : sizeOf(codec.encode(said.cause)))
          + (said.origin === undefined ? 0 : sizeOf(codec.encode(said.origin)))
        expect(unit.size - held).toBeLessThanOrEqual(counted)
        expect(unit.size + 2).toBeLessThanOrEqual(takes)
        longest = Math.max(longest, unit.size + 2 - takes)
      }
    }
    // And the room is used: something numbered came within a few bytes of all that is taken.
    expect(longest).toBeGreaterThan(-40)
  })
})

describe('wire origin metadata', () => {
  it('validates origin synchronously in ready() before numbering and copies it to isolate later mutations', () => {
    const set = setup({ role: 'dials', connections: 'one', session: 'a' })
    const frame = { kind: 'tell', to: 'x', event: 'hi' } as const
    expect(() => ready(set, frame, { origin: { from: '' } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', ref: '' } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', ref: 123 as never } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', step: -1 } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', step: Number.MAX_SAFE_INTEGER + 1 } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', opId: 1.5 } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', opId: Number.MAX_SAFE_INTEGER + 1 } })).toThrow(TypeError)
    expect(() => ready(set, frame, { origin: { from: 's1', extra: true } as never })).toThrow(TypeError)
    // Exact 256-byte boundary passes (`{"from":"` + 245 chars + `"}` = 256 bytes); 257+ throws RangeError.
    expect(() => ready(set, frame, { origin: { from: 'x'.repeat(245) } })).not.toThrow()
    expect(() => ready(set, frame, { origin: { from: 'x'.repeat(246) } })).toThrow(RangeError)
    expect(() => ready(set, frame, { origin: { from: 'x'.repeat(1020) } })).toThrow(RangeError)
    // Multi-byte UTF-8: 85 `€` chars pass `.length <= 256` (85) but encode to 255 + 11 = 266 UTF-8 bytes > 256.
    expect(() => ready(set, frame, { origin: { from: '€'.repeat(85) } })).toThrow(RangeError)

    // Pre-encode length guard rejects huge strings before calling codec.encode on origin, and valid origins are encoded once.
    let originEncodeCalls = 0
    const trackedCodec = {
      ...json,
      encode: (value: unknown) => {
        if (typeof value === 'object' && value !== null && 'from' in value) originEncodeCalls++
        return json.encode(value)
      },
    }
    const trackedSet = setup({ role: 'dials', connections: 'one', session: 'a', codec: trackedCodec })
    expect(() => ready(trackedSet, frame, { origin: { from: 'x'.repeat(300) } })).toThrow(RangeError)
    expect(originEncodeCalls).toBe(0)
    const trackedStep = core(trackedSet)
    const trackedState = start()
    trackedStep(trackedState, { is: 'carry', on: 1 })
    const encodedOnce = ready(trackedSet, frame, { origin: { from: 'win-1', step: 1 } })
    trackedStep(trackedState, { is: 'send', one: encodedOnce, backlog: 0 })
    expect(originEncodeCalls).toBe(1)

    // Each `how` and `origin` own-property is read at most once (no getter TOCTOU between validation, encode, and tap).
    expect(() => ready(set, frame, null as never)).toThrow(TypeError)
    let causeReads = 0
    let originSlotReads = 0
    let privateReads = 0
    let fromReads = 0
    let refReads = 0
    const hostileOrigin = {
      get from() { return ++fromReads === 1 ? 'win-1' : 'x'.repeat(500) },
      get ref() { return ++refReads === 1 ? 'panel' : '' },
    }
    const hostileHow = {
      get cause() { return ++causeReads === 1 ? 'ok-cause' : 'x'.repeat(2000) },
      get origin() { return ++originSlotReads === 1 ? hostileOrigin : undefined },
      get private() { return ++privateReads === 1 },
    }
    const fromHostile = ready(set, frame, hostileHow)
    expect([causeReads, originSlotReads, privateReads, fromReads, refReads]).toEqual([1, 1, 1, 1, 1])
    expect(fromHostile.about.cause).toBe('ok-cause')
    expect(fromHostile.encodedCause).toBe(JSON.stringify('ok-cause'))
    expect(fromHostile.about.origin).toEqual({ from: 'win-1', ref: 'panel' })
    expect(Object.isFrozen(fromHostile.about.origin)).toBe(true)
    expect(fromHostile.about.private).toBe(true)

    // A custom codec throwing while encoding cause or origin throws a sanitized TypeError (never leaking codec details).
    const metaThrowCodec = {
      ...json,
      encode: (value: unknown) => {
        if (value === 'secret-cause' || (typeof value === 'object' && value !== null && 'from' in value)) {
          throw new Error('codec leaked secret-cause')
        }
        return json.encode(value)
      },
    }
    const metaThrowSet = setup({ role: 'dials', connections: 'one', session: 'a', codec: metaThrowCodec })
    expect(() => ready(metaThrowSet, frame, { cause: 'secret-cause' })).toThrow(/^A frame could not be put into text$/)
    expect(() => ready(metaThrowSet, frame, { origin: { from: 's1' } })).toThrow(/^A frame could not be put into text$/)

    // Negative zero counts normalize to +0 when copied.
    const negZero = ready(set, frame, { origin: { from: 'win-1', step: -0, opId: -0 } })
    expect(Object.is(negZero.about.origin?.step, 0)).toBe(true)
    expect(Object.is(negZero.about.origin?.opId, 0)).toBe(true)

    const mutable = { from: 'win-1', step: 3, opId: 7, ref: 'panel' }
    const prepared = ready(set, frame, { cause: 'trace', origin: mutable })
    mutable.from = 'mutated'
    expect(prepared.about.origin).toEqual({ from: 'win-1', step: 3, opId: 7, ref: 'panel' })
    expect(prepared.about.cause).toBe('trace')
  })

  it('rejects malformed or oversized inbound origin, broken codec encode, and continuation-part origin as not a frame', () => {
    const bad = [
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: '' } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1', ref: '' } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1', ref: 123 } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1', step: Number.MAX_SAFE_INTEGER + 1 } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1', opId: Number.MAX_SAFE_INTEGER + 1 } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1', extra: 1 } }]),
      '[{"seq":1,"frame":{"kind":"tell","to":"x","event":1},"origin":{"from":"s1","__proto__":{"polluted":true}}}]',
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: '€'.repeat(85) } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 'x'.repeat(246) } }]),
      JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 'x'.repeat(1020) } }]),
    ]
    const greet = JSON.stringify([{ link: 1, session: 'b', taken: 0 }])
    for (const message of bad) {
      const set = setup({ role: 'dials', connections: 'one', session: 'a' })
      const step = core(set)
      const state = start()
      step(state, { is: 'carry', on: 1 })
      step(state, { is: 'data', on: 1, message: greet, backlog: 0 })
      const effects = step(state, { is: 'data', on: 1, message, backlog: 0 })
      expect(effects.some((e) => e.do === 'ended' && e.ending.why === 'not a frame')).toBe(true)
    }

    // A custom codec throwing while measuring inbound origin ends the link `not a frame` instead of escaping step().
    const throwingCodec = {
      ...json,
      encode: (value: unknown) => {
        if (typeof value === 'object' && value !== null && 'from' in value) throw new TypeError('cannot encode origin')
        return json.encode(value)
      },
    }
    const throwSet = setup({ role: 'dials', connections: 'one', session: 'a', codec: throwingCodec })
    const throwStep = core(throwSet)
    const throwState = start()
    throwStep(throwState, { is: 'carry', on: 1 })
    throwStep(throwState, { is: 'data', on: 1, message: greet, backlog: 0 })
    const throwEffects = throwStep(throwState, { is: 'data', on: 1, message: JSON.stringify([{ seq: 1, frame: { kind: 'tell', to: 'x', event: 1 }, origin: { from: 's1' } }]), backlog: 0 })
    expect(throwEffects.some((e) => e.do === 'ended' && e.ending.why === 'not a frame')).toBe(true)

    // Continuation parts carrying origin/cause are rejected before calling codec.encode on metadata.
    let contMetaEncodes = 0
    const contCodec = {
      ...json,
      encode: (value: unknown) => {
        if (value === 'bad-cont' || (typeof value === 'object' && value !== null && 'from' in value)) contMetaEncodes++
        return json.encode(value)
      },
    }
    const set = setup({ role: 'dials', connections: 'one', session: 'a', codec: contCodec })
    const step = core(set)
    const state = start()
    step(state, { is: 'carry', on: 1 })
    step(state, { is: 'data', on: 1, message: greet, backlog: 0 })
    step(state, { is: 'data', on: 1, message: JSON.stringify([{ seq: 1, part: 0, of: 2, data: '{"kind":"tell",', origin: { from: 's1', step: 1 } }]), backlog: 0 })
    contMetaEncodes = 0
    const effects = step(state, { is: 'data', on: 1, message: JSON.stringify([{ seq: 2, part: 1, of: 2, data: '"to":"x","event":1}', cause: 'bad-cont', origin: { from: 's1', step: 1 } }]), backlog: 0 })
    expect(effects.some((e) => e.do === 'ended' && e.ending.why === 'not a frame')).toBe(true)
    expect(contMetaEncodes).toBe(0)
  })
})

describe('state-space drain barriers', () => {
  it('never resolves prematurely and never hangs across backpressure, overtaken results, drops, chunking, and close', () => {
    // 1. Overlapping drains on a single connection with close race
    const single = space({
      kind: 'once',
      kept: 1,
      lanes: [
        [{ does: 'send', by: 'a' }, { does: 'drain', by: 'a' }, { does: 'send', by: 'a' }, { does: 'drain', by: 'a' }],
        [{ does: 'close', by: 'b', bye: 'ended' }],
      ],
    })
    expect(single.states).toBeGreaterThan(20)
    expect(single.rests).toBeGreaterThan(0)

    // 2. Backpressure + overtaken view results + connection drop + resume
    const results = space({
      kind: 'opens',
      kept: 1,
      frames: 'results',
      lanes: [
        [{ does: 'send', by: 'a' }, { does: 'send', by: 'a' }, { does: 'drain', by: 'a' }, { does: 'send', by: 'a' }],
        [{ does: 'drop' }],
      ],
    })
    expect(results.states).toBeGreaterThan(50)
    expect(results.rests).toBeGreaterThan(0)

    // 3. Multi-part chunked frames + drain + drop/resume
    const chunked = space({
      kind: 'opens',
      kept: 2,
      frames: { part: 64 },
      lanes: [
        [{ does: 'send', by: 'a' }, { does: 'drain', by: 'a' }],
        [{ does: 'drop' }],
      ],
    })
    expect(chunked.states).toBeGreaterThan(50)
    expect(chunked.rests).toBeGreaterThan(0)

    // 4. Listener restart (session lost) while drain is pending
    const restarted = space({
      kind: 'opens',
      lanes: [
        [{ does: 'send', by: 'a' }, { does: 'drain', by: 'a' }],
        [{ does: 'restart' }],
      ],
    })
    expect(restarted.states).toBeGreaterThan(10)
    expect(restarted.rests).toBeGreaterThan(0)
  })

  it('resolves direct core drain events immediately to ok: true when idle and ok: false when ended', () => {
    const step = core(setup({ role: 'dials', connections: 'one', session: 'a' }))
    const state = start()
    expect(step(state, { is: 'drain', id: 1 })).toEqual([{ do: 'drained', id: 1, ok: true }])
    step(state, { is: 'close' })
    expect(step(state, { is: 'drain', id: 2 })).toEqual([{ do: 'drained', id: 2, ok: false }])
  })
})

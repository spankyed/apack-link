// A system to put at an end of a link in a scenario: a port that notes everything it is told, asked and has
// followed, and does only what the scenario has it do. And the other side of each: an ask and a view as whoever
// made them sees them.
import type { Failure } from '../frames.js'
import type { Origin, Sending } from '../link.js'
import type { Following, Outcome, Port } from '../peer.js'

/** An ask as the system asked sees it. */
export interface Asked {
  readonly to: string
  readonly name: string
  readonly args: unknown
  readonly cause?: string
  readonly origin?: Origin
  readonly private?: true
  heard(update: unknown, how?: Sending): void
  ended(outcome: Outcome, how?: Sending): void
  /** How many times it was told whoever asked has gone. */
  left: number
  /** Metadata carried on the last `left` frame, if any. */
  leftHow?: Sending
}

/** A followed view as the system running it sees it. */
export interface Viewed {
  readonly feature: string
  readonly view: string
  readonly args: unknown
  readonly cause?: string
  readonly origin?: Origin
  readonly private?: true
  shown(update: unknown, how?: Sending): void
  over(failure: Failure, how?: Sending): void
  /** How many times it was stopped. */
  stopped: number
  /** Metadata carried on the last `unfollow` frame, if any. */
  stoppedHow?: Sending
}

export interface Desk {
  readonly port: Port
  readonly told: Array<{ to: string; event: unknown; cause?: string; origin?: Origin; private?: true }>
  readonly asks: Asked[]
  readonly views: Viewed[]
}

/**
 * A system that notes what reaches it. `tell`, `ask` and `follow` are called as each arrives, to answer or show
 * there and then or to put it off into a lane; `follow` may return what the view's `Following` has beside `stop`.
 */
export function desk(does: { tell?(to: string, event: unknown, how?: Sending): void; ask?(asked: Asked): void; follow?(viewed: Viewed): Pick<Following, 'caughtUp'> | void } = {}): Desk {
  const made: Desk = {
    told: [],
    asks: [],
    views: [],
    port: {
      tell: (to, event, how) => {
        made.told.push({ to, event, ...(how?.cause === undefined ? {} : { cause: how.cause }), ...(how?.origin === undefined ? {} : { origin: how.origin }), ...(how?.private === true ? { private: true as const } : {}) })
        does.tell?.(to, event, how)
      },
      ask: (to, name, args, heard, ended, how) => {
        const asked: Asked = { to, name, args, ...(how?.cause === undefined ? {} : { cause: how.cause }), ...(how?.origin === undefined ? {} : { origin: how.origin }), ...(how?.private === true ? { private: true as const } : {}), heard, ended, left: 0 }
        made.asks.push(asked)
        does.ask?.(asked)
        return (leaveHow) => { asked.left++; if (leaveHow !== undefined) asked.leftHow = leaveHow }
      },
      follow: (feature, view, args, shown, over, how) => {
        const viewed: Viewed = { feature, view, args, ...(how?.cause === undefined ? {} : { cause: how.cause }), ...(how?.origin === undefined ? {} : { origin: how.origin }), ...(how?.private === true ? { private: true as const } : {}), shown, over, stopped: 0 }
        made.views.push(viewed)
        const more = does.follow?.(viewed)
        const stop = (stopHow?: Sending): void => { viewed.stopped++; if (stopHow !== undefined) viewed.stoppedHow = stopHow }
        return { stop, [Symbol.dispose]: () => { stop() }, ...(more ?? {}) }
      },
    },
  }
  return made
}

/** An ask as whoever made it sees it: what it heard and how it ended, in order, and `leave` to go. */
export interface Asking {
  readonly heard: unknown[]
  readonly ended: Outcome[]
  /** Everything that reached the asker and what the asker did, in the order it happened. */
  readonly log: string[]
  leave(how?: Sending): void
}

export function asking(of: Port, to: string, name: string, args: unknown, how?: Sending): Asking {
  const made: Asking = { heard: [], ended: [], log: [], leave: (leaveHow) => { made.log.push('left'); gone(leaveHow) } }
  const gone = of.ask(to, name, args,
    (update) => { made.heard.push(update); made.log.push('heard') },
    (outcome) => { made.ended.push(outcome); made.log.push('ended') },
    how)
  return made
}

/** A view as whoever follows it sees it. */
export interface Watching {
  readonly shown: unknown[]
  readonly over: Failure[]
  readonly log: string[]
  stop(how?: Sending): void
}

export function watching(of: Port, feature: string, view: string, args: unknown, how?: Sending): Watching {
  const made: Watching = { shown: [], over: [], log: [], stop: (stopHow) => { made.log.push('stopped'); following.stop(stopHow) } }
  const following = of.follow(feature, view, args,
    (update) => { made.shown.push(update); made.log.push('shown') },
    (failure) => { made.over.push(failure); made.log.push('over') },
    how)
  return made
}

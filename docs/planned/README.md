# Planned Features

Status: planned, 2026-12-04 (after `#40` `fix/close-isolation` merged on `f593eda`).

[The initial plan](../plan.md) (Steps 0–14) is complete, and `@apackdev/link` already matches `@apackdev/state`'s built
`Port` / `Following` / `Outcome` / `Clock` contracts structurally. Nothing below is required for the current
`@apackdev/state` kernel; each item closes a specific gap required by planned `@apackdev/state` capabilities or removes
a real workaround in `monorepo` without violating [the rules](../../CLAUDE.md) (single ordered stream, pure core, zero
runtime dependencies, no silent framing bypass).

## Index & Priority Order

| Priority | Item | What it unlocks | Coordinated with |
|---|---|---|---|
| **Done** | [1. Dedicated wire `origin` / metadata slot](#1-dedicated-wire-origin--metadata-slot-p1) | Exact cross-system causal edges across `@apackdev/link`, deleting ~150 lines of conservative blinding heuristics in `apack-state/src/inspect.ts` without colliding with `monorepo`'s W3C `PerformanceCarrier` in `Sending.cause` | `apack-state/docs/planned/wire-correlation-ids.md` (+ `AS-1`/`AS-3` if bundled) |
| **Done** | [2. Native `[Symbol.dispose]()` (`using`) support](#2-native-symboldispose-using-support-p2) | Uniform `using` teardown on `Link`, `Listener`, `Accepting`, `Following`, and `Transport`, matching `apack-state` (`System`, `Connected`, `DefectGuard`) and `monorepo` | `apack-state`, `monorepo` |
| **Done** | [3. `Link.drain()` flush-acked barrier](#3-linkdrain-flush-acked-barrier-p2) | Awaitable peer-acknowledgement barrier for graceful shutdown and pack hot-reload/uninstall before `close()` | `apack-state/docs/planned/pack-fault-containment-and-drain.md` |
| **Done** | [4. `stream(duplex, { initialBytes })` & `Sending` symmetry](#4-streamduplex--initialbytes--and-sending-symmetry-p2) | Removes `socket.unshift` + `closedDuringHandoff` microtask handoff workaround in `monorepo`'s `tool-client.ts`; preserves `private` on inbound `onFrame` and allows `Sending` on `left`/`unfollow` | `monorepo` (`packages/apack-host/src/transport/tool-client.ts`) |

---

## 1. Dedicated Wire `origin` / Metadata Slot (P1)

### Problem

- `@apackdev/state/inspect` currently maintains ~150 lines of heuristic matching (`Pool`, `Channel`, `Shouts`, blind
  counts) because no sender correlation token crosses `@apackdev/link`. Concurrent same-name tells/asks from two
  windows, lagging broadcasts, and queued progress updates blind the inspector.
- `apack-link` already carries one optional metadata string on numbered entries (`Sent.cause?: string`, capped at
  `CAUSE = 1024` encoded bytes in `src/core.ts`). However, `monorepo` already occupies `Sending.cause` with
  JSON-encoded W3C `PerformanceCarrier` (`{ traceparent, tracestate }`) in
  `packages/apack-host/src/transport/link-protocol.ts` — and already has to double-JSON-encode and drop `tracestate` to
  stay under 1024 bytes.
- Reusing `Sending.cause` for `apack-state`'s `WireOrigin { from, step, opId? }` would collide with `PerformanceCarrier`
  or force brittle string-packing.

### Proposed Design

- Add an optional, payload-free `origin` field (or a small bounded string/structured metadata slot alongside `cause`) on
  `Sending` (`src/core.ts`), numbered wire entries (`Sent` and `part: 0` chunk headers in `src/core.ts` / `docs/wire.md`),
  `Link.onFrame`, and `Port` in `src/peer.ts`.
- Carry `origin` on all causal frame kinds (`tell`, `ask`, `progress`, `answer`, `follow`, `shown`, `over`), and
  optionally on `left`/`unfollow` (see Item 4) if cancellation edges are tracked.
- Bound the encoded size of `origin` strictly (same discipline as `CAUSE`, updating `LEAST` and `around()` if needed),
  refusing oversized values synchronously before numbering so no sequence gap can occur.
- Keep `origin` strictly optional (`undefined` omitted on the wire) for zero overhead in uninspected runs.
- **Coordinate with `apack-state` `AS-1`/`AS-3`:** Before bumping `LINK` (or adding wire keys pre-1.0), decide whether
  host/kernel opaque delivery metadata (`from` / `meta`) shares this envelope extension so the wire protocol only
  changes once.

### Verification

- Update `docs/wire.md` and `tests/wire.spec.ts` golden transcript.
- Extend `src/testing/scenarios.ts` and `tests/core.spec.ts` / `tests/peer.spec.ts` to verify `origin` round-trips
  across whole frames, chunked frames (`part: 0`), resume after disconnect, and peer hold without altering ordering or
  colliding with `cause`.

---

## 2. Native `[Symbol.dispose]()` (`using`) Support (P2)

### Problem

`apack-state` (`System`, `Connected`, `DefectGuard`) and `monorepo` (`HostTransport`, `ToolClient`, `ToolSocketServer`)
all implement `[Symbol.dispose]()` for deterministic `using` cleanup. `apack-link` implements none, forcing every caller
(`apack-state/src/testing.ts`, `monorepo`'s `tool-server.ts`, `renderer/src/transport/index.ts`, test helpers) to wrap
`close()` / `stop()` manually.

### Proposed Design

- Add `/// <reference lib="esnext.disposable" preserve="true" />` (matching `apack-state/src/testing-core.ts`) so
  consumers on TypeScript 5.7+ (`tsconfig.floor.json`) get `Disposable` typing without requiring `esnext.disposable` in
  their own `lib`.
- Implement idempotent `[Symbol.dispose](): void` delegating to:
  - `Link`, `Listener`, `Accepting`, `Transport` → `close()`
  - `Following` → `stop()`
- Preserve existing `close()` / `stop()` methods; `[Symbol.dispose]()` must never throw if already closed/stopped.

### Verification

- Typecheck on both TS 5.9 (`npm run typecheck`) and TS 5.7 floor (`npm run typecheck:floor`).
- Add `using` specs in `tests/link.spec.ts` and `tests/peer.spec.ts`, and update `REFERENCE.md`.

---

## 3. `Link.drain()` Flush-Acked Barrier (P2)

### Problem

`Link` currently exposes synchronous `kept()` and `waiting()` counters and immediate `close(bye?)`. During graceful
shutdown or pack hot-reload/uninstall (`apack-state/docs/planned/pack-fault-containment-and-drain.md`), a host cannot
await acknowledgement of already-queued frames (and peer-held frames) without polling.

### Proposed Design

- Add `drain(): Promise<boolean>` on `Link` and on `Peer` (returned by `join()`, waiting for held frames to leave the
  peer hold after active views' `caughtUp` callbacks settle before chaining `link.drain()`):
  - Captures a barrier watermark for all frames accepted before `drain()` was called, coalescing identical watermarks
    in O(1) (including overtaken `shown` updates).
  - Resolves to `true` once every frame up to that watermark has been acknowledged (`taken >= watermark`, or
    immediately on an open idle link), or to `false` when the link ends (`onEnd`) before acknowledgement (or
    immediately on an already-ended link) — never hangs on a dead link.
  - Purely event-driven in `core.ts` / `link.ts` / `peer.ts` (no clock or polling; obeys "a link never waits on a
    clock").
  - Callers needing a shutdown deadline race `drain()` against their own `Clock` / `AbortSignal` before calling
    `close()`.

### Verification

- Deterministic ordering specs under `@apackdev/orderings` covering: empty link (resolves immediately), in-flight kept
  frames, queued waiting frames under backpressure, mid-drain reconnect/resume, and link ending before ack.

---

## 4. `stream(duplex, { initialBytes })` and `Sending` Symmetry (P2)

### Problem

1. **Auth-handshake pre-read bytes (`src/stream.ts`):** When a host performs a pre-link socket handshake (such as
   `monorepo`'s local-tool socket auth in `packages/apack-host/src/transport/tool-client.ts`), trailing bytes of the
   first link frame can arrive in the same TCP/UDS chunk as the handshake response. Because `stream(duplex, options)`
   accepts no `initialBytes`, callers currently rely on `socket.unshift(initialBytes)` plus a `closedDuringHandoff`
   microtask `socket.emit('data', initialBytes)` workaround.
2. **`Sending` asymmetry (`src/link.ts`, `src/peer.ts`):**
   - `Link.onFrame` passes `(frame, cause?)` and drops `private`, so `join()` cannot forward `private` into inbound
     `Port` calls (`peer.ts` constructs `{ cause }` only).
   - `Port.ask` returns `() => void` and `Following.stop` takes no arguments, so `left` and `unfollow` frames cannot
     carry `how?: Sending`.

### Proposed Design

- **`StreamOptions.initialBytes?: Uint8Array`:** Optional bytes fed through `stream()`'s framing parser as soon as the
  first `onData` listener attaches (before/ahead of subsequent `duplex` `data` events, and even if `duplex` already
  ended after delivering those bytes).
- **Inbound `Sending` & cancel `how`:**
  - Extend `onFrame` (or pass `how?: Sending` / `(frame, cause?, isPrivate?)`) so `private` survives end-to-end when
    needed for telemetry redaction, keeping existing 1- and 2-arg listeners compatible.
  - Allow optional `how?: Sending` on the cancel closure returned by `Port.ask` (`left`) and on `Following.stop(how?)`
    (`unfollow`), forwarding it to `link.send`.

### Verification

- `tests/transports.spec.ts`: `stream()` with `initialBytes` containing a full frame, a split frame continuing in live
  `data`, and a frame arriving on an already-ended duplex.
- `tests/peer.spec.ts`: `private` and `left`/`unfollow` `Sending` round-trip specs.

---

## Explicitly Out of Scope (Keep Out of `apack-link`)

These remain intentionally outside `@apackdev/link` (see [docs/design.md](../design.md), [docs/deferred/](../deferred/),
and [docs/wont-do/](../wont-do/)):

- **Multi-lane transport multiplexing** (e.g., `monorepo`'s `muxTransport` separating off-bus Control RPC from the Link
  lane): `@apackdev/link` is one strictly ordered stream.
- **Host admission, auth, TLS, session expiry, and payload contract validation:** Owned by the host and `@apackdev/state`.
- **Application routing envelopes and BigInt/cycle codecs:** Owned by host/app codecs (`Codec` is already injectable).
- **Credit-based per-stream flow control:** Only revisit if high-volume non-coalescing streams (terminal bytes, LLM
  tokens) ever move onto `@apackdev/link` ([won't do: credit-based flow control](../wont-do/credit-based-flow-control.md)).
- **Direct Rust/elmdb incremental view diffs:** Deferred ([views from the engine](../deferred/views-from-the-engine.md)).

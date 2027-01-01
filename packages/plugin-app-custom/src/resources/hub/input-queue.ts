import type { ResourceProtocol } from "../protocol.js"

type Input = ResourceProtocol.Input
/** `done` hears that the input (or a newer one that took its place) reached the resource, and when. */
type Item = {
  /** Absent on the lifting of fingers left down, which runs whoever holds the resource by then. */
  readonly token?: string
  readonly event: Input
  readonly done?: (at: number | undefined) => void
}

/** Pending inputs per resource; beyond this the broker refuses new ones (lifting a finger is always accepted). */
export const inputQueueLimit = 128

/**
 * One resource's input queue. Inputs start in order, and only while the control token that queued them still holds the
 * resource: giving control back (or another take) discards whatever is still pending, and `reset` lifts the fingers
 * left on the screen once the inputs in flight finish.
 *
 * Up to `window` inputs are on their way at once, for resources that apply them in the order they were sent: one at a
 * time, a device 50 ms away would take 20 points of a drag per second and hear of its end a round trip late.
 *
 * The queue stays short because consecutive moves of the same finger collapse into the newest position (a slow
 * adapter skips intermediate positions instead of replaying them late) and adjacent text joins into one insert.
 * `began`/`ended`/`cancelled`, keys, buttons and text keep their order. After Expo serve-emu's
 * `control-input-queue.ts` (expo-device-hub rev 42918bc).
 */
export function makeInputQueue(options: {
  /** Resolves once applied, with the resource's own clock then if it says. */
  readonly apply: (event: Input) => Promise<number | void>
  /** Whether `token` still holds control; checked before each input runs. */
  readonly holds: (token: string) => boolean
  /** An input failed; never pass the event on (text may be a password). */
  readonly failed: (error: unknown) => void
  readonly limit?: number
  readonly window?: number
}) {
  const limit = options.limit ?? inputQueueLimit
  const window = options.window ?? 1
  const queue: Item[] = []
  /** Fingers down on the resource, from the inputs sent so far. */
  const contacts = new Map<number, { x: number; y: number }>()
  const flying = new Set<Promise<void>>()
  const state = { lift: false }

  const push = (item: Item) => {
    const event = item.event
    if (event.type === "touch" && event.phase === "moved") {
      const pointer = event.pointer ?? 0
      // The newest queued move of this finger, if only other fingers' moves follow it.
      const index = queue.findLastIndex((queued) => !(isMove(queued.event) && (queued.event.pointer ?? 0) !== pointer))
      const found = queue[index]
      if (found && found.token === item.token && isMove(found.event)) {
        queue[index] = { done: found.done, ...item }
        return true
      }
    }
    const last = queue.at(-1)
    if (last && event.type === "text" && last.token === item.token && last.event.type === "text") {
      queue[queue.length - 1] = { done: last.done, ...item, event: { type: "text", text: last.event.text + event.text } }
      return true
    }
    const lifting = event.type === "touch" && (event.phase === "ended" || event.phase === "cancelled")
    if (queue.length >= limit && !lifting) return false
    queue.push(item)
    return true
  }

  const track = (event: Input) => {
    if (event.type !== "touch") return
    const pointer = event.pointer ?? 0
    if (event.phase === "ended" || event.phase === "cancelled") return void contacts.delete(pointer)
    contacts.set(pointer, { x: event.x, y: event.y })
  }

  const start = (item: Item) => {
    track(item.event)
    const run = options
      .apply(item.event)
      .then((at) => item.done?.(at ?? undefined), options.failed)
      .finally(() => {
        flying.delete(run)
        advance()
      })
    flying.add(run)
  }

  const advance = () => {
    // Fingers lift only once everything sent before has been applied.
    if (state.lift && flying.size > 0) return
    if (state.lift) {
      state.lift = false
      queue.unshift(
        ...[...contacts].map(
          ([pointer, at]): Item => ({
            event: { type: "touch", phase: "cancelled", x: at.x, y: at.y, ...(pointer ? { pointer } : {}) },
          }),
        ),
      )
    }
    while (flying.size < window) {
      const item = queue.shift()
      if (!item) return
      if (item.token !== undefined && !options.holds(item.token)) {
        queue.length = 0
        return
      }
      start(item)
    }
  }

  return {
    /** Queues `events`; `false` when the queue was full and some were refused. `done` hears of the last one. */
    enqueue(token: string, events: readonly Input[], done?: Item["done"]) {
      const accepted = events
        .map((event, index) => push({ token, event, ...(done && index === events.length - 1 ? { done } : {}) }))
        .every(Boolean)
      advance()
      return accepted
    },
    /**
     * Control ended: drop pending inputs and lift the fingers still down. Resolves once the inputs in flight and the
     * lifting are done, so the hand-back is announced only after the last input took effect.
     */
    reset() {
      queue.length = 0
      if (contacts.size > 0) {
        state.lift = true
        advance()
      }
      return idle()
    },
    get size() {
      return queue.length
    },
    /** Resolves when nothing is running or pending. */
    idle,
  }

  async function idle(): Promise<void> {
    if (flying.size === 0) return
    await Promise.all(flying)
    return idle()
  }
}

function isMove(event: Input): event is Extract<Input, { type: "touch" }> {
  return event.type === "touch" && event.phase === "moved"
}

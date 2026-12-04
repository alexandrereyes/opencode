/**
 * The plugin's own `handoff` (`docs/browser-handoff.md`, "The plugin's own handoff"). Since browse 0.2.0 a handoff the
 * relay holds refuses every input on its tab, the viewer's included, and nothing but a click on the real page ends
 * it, so one started on a browser nobody sits at could only time out. The plugin therefore runs the wait itself: the
 * agent's `handoff` call never reaches the relay, which keeps taking Alexandre's input from the apps. The call draws a
 * card in the tab (`card.ts`), blocks, and answers what browse would: `{"outcome":"continued","tab":…}`, or a failure
 * whose text is `{"outcome":"timeout"|"closed"|"cancelled","tab":…}`.
 */
import { Tool } from "@opencode/schema/tool"
import { Clock, Deferred, Effect } from "effect"
import type { TabRef } from "../resources/adapters/browse-relay.js"
import { browseName, fieldsOf, namedTabs, tabRef } from "./calls.js"
import type { HandoffPage } from "./card.js"

export const waitLimits = {
  /** browse's default for a call without `timeoutSeconds`. */
  timeoutSeconds: 600,
  /** Between two looks at the card. */
  pollMs: 500,
}

/** How a wait ends, in browse's words. */
export type WaitOutcome = "continued" | "timeout" | "closed" | "cancelled"

/** A `handoff` call that waits now. */
export interface Wait {
  /** The wait's own ID, which its card carries. */
  readonly id: string
  readonly sessionID: string
  /** The tool part that waits (`Tool.Context.id`). */
  readonly callID: string
  /** browse's integer of the tab, and its chosen id when it has one. */
  readonly tab: number
  readonly chosen?: string
  /** The call's `message` and `tab` as the agent wrote them, which tell two waits of one tool part apart. */
  readonly message: unknown
  readonly ref: TabRef
  /** Ends the wait from outside the page; false when it already ended. */
  readonly settle: (outcome: "continued" | "cancelled") => boolean
}

/**
 * Every wait of this process: a call runs in its own Location's plugin instance, while the refusal of other agents'
 * calls and the apps' `continue` come from any.
 */
export function makeWaits() {
  const waits = new Map<string, Wait>()
  return {
    add: (wait: Wait) => void waits.set(wait.id, wait),
    remove: (id: string) => void waits.delete(id),
    list: (): readonly Wait[] => [...waits.values()],
    /** The wait on a tab a call names, by browse's integer or its chosen id. */
    on: (ref: TabRef) =>
      [...waits.values()].find((wait) => (typeof ref === "number" ? wait.tab === ref : wait.chosen === ref)),
    /**
     * The wait of a recorded handoff call (`registry.ts` `Entry`): same session, tool part, message and tab (a Code
     * Mode program may hold several). Never a guess: a Continue for a handoff that ended must not end another.
     */
    of: (call: { readonly sessionID: string; readonly callID: string; readonly input: unknown }) => {
      const fields = fieldsOf(call.input)
      const ref = tabRef(fields.tab)
      return [...waits.values()].find(
        (wait) =>
          wait.sessionID === call.sessionID &&
          wait.callID === call.callID &&
          wait.message === fields.message &&
          wait.ref === ref,
      )
    },
  }
}

export type Waits = ReturnType<typeof makeWaits>

declare global {
  var opencodeCustomBrowserHandoffWaits: Waits | undefined
}

/** Not module scope: the plugin loader evaluates this module again for every Location (see `sharedRegistry`). */
export function sharedWaits() {
  globalThis.opencodeCustomBrowserHandoffWaits ??= makeWaits()
  return globalThis.opencodeCustomBrowserHandoffWaits
}

/**
 * What the model reads for `handoff` instead of browse's own description, which since 0.3.0 tells it to try a captcha
 * first. Alexandre wants a captcha handed off at once.
 */
export const handoffDescription = [
  "Ask the user to do something in a tab only a person can do (sign in, 2FA, a captcha, a payment confirmation) and wait until they finish.",
  "The tab shows a card with your message and a Continue button, which the user clicks in the browser or from their phone.",
  "Returns `outcome`: continued, timeout, closed (the tab went away) or cancelled.",
  "Never solve a captcha or another interactive challenge yourself, and do not try it first: hand it off at once.",
  "Re-read the page afterwards: it has probably changed.",
].join(" ")

/** browse tools that only read a tab: they run on a tab a handoff waits on. Everything else is refused there. */
const readers = new Set([
  "screenshot",
  "screenshot_diff",
  "snapshot",
  "console",
  "network",
  "pdf",
  "status",
  "settings",
])

/**
 * The refusal of a browse call that would act on a tab a handoff waits on, in the words browse 0.2.0 and later use for
 * their own handoffs: the page is Alexandre's until he continues. Reading it stays allowed, and another `handoff`
 * replaces the one that waits (as on browse).
 */
export function waitingRefusal(waits: Pick<Waits, "on">, tool: string, input: unknown) {
  const name = browseName(tool)
  if (!name || name === "handoff" || readers.has(name)) return undefined
  if (name === "tabs" && (fieldsOf(input).action ?? "list") === "list") return undefined
  if (!namedTabs(name, input).some((ref) => waits.on(ref) !== undefined)) return undefined
  return `browse blocked ${name}: a handoff is waiting on the user in this tab. Wait for that handoff call to return; do not work around it through another tab, session, the shell or the browse CLI.`
}

/**
 * `handoff`'s execution: checks the call as browse does, registers the wait, and blocks until Continue (on the card,
 * or the apps' `continue`), the timeout, the tab closing, another handoff taking the tab, or the call's own stop.
 */
export function makeHandoffExecute(input: {
  readonly waits: Waits
  readonly page: HandoffPage
  readonly pollMs?: number
}) {
  const pollMs = input.pollMs ?? waitLimits.pollMs
  const fail = (message: string) => new Tool.Error({ message })
  return (
    args: unknown,
    context: Pick<Tool.Context, "sessionID" | "id" | "cancel">,
  ): Effect.Effect<Tool.Result, Tool.Error> =>
    Effect.gen(function* () {
      const fields = fieldsOf(args)
      const message = typeof fields.message === "string" ? fields.message.trim() : ""
      if (!message) return yield* fail("message is required")
      const seconds = fields.timeoutSeconds ?? waitLimits.timeoutSeconds
      if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1)
        return yield* fail(
          `timeoutSeconds must be a whole number of seconds, at least 1 (it defaults to ${waitLimits.timeoutSeconds}); got ${JSON.stringify(seconds)}`,
        )
      const ref = tabRef(fields.tab)
      if (ref === undefined) return yield* fail("tab is required: the id navigate or tabs new returned")
      const found = yield* Effect.tryPromise({
        try: () => input.page.resolve(ref),
        catch: (error) => fail(error instanceof Error ? error.message : String(error)),
      })
      const signal = Deferred.makeUnsafe<"continued" | "cancelled">()
      const wait: Wait = {
        id: `wait_${crypto.randomUUID().replaceAll("-", "")}`,
        sessionID: context.sessionID,
        callID: context.id,
        tab: found.tab,
        ...(found.id === undefined ? {} : { chosen: found.id }),
        message: fields.message,
        ref,
        settle: (outcome) => Deferred.doneUnsafe(signal, Effect.succeed(outcome)),
      }
      // Another handoff on the tab replaces the one that waits there.
      input.waits.on(found.tab)?.settle("cancelled")
      input.waits.add(wait)
      const deadline = (yield* Clock.currentTimeMillis) + seconds * 1_000
      const watch: Effect.Effect<WaitOutcome> = Effect.gen(function* () {
        while (true) {
          const look = yield* Effect.promise((abort) =>
            input.page.look(wait.tab, wait.id, message, abort).catch(() => "unreachable" as const),
          )
          if (look === "continued" || look === "closed") return look
          const left = deadline - (yield* Clock.currentTimeMillis)
          if (left <= 0) return "timeout"
          yield* Effect.sleep(Math.min(pollMs, left))
        }
      })
      const outcome = yield* Effect.raceAllFirst([
        watch,
        Deferred.await(signal),
        ...(context.cancel ? [Effect.as(context.cancel, "cancelled" as const)] : []),
      ]).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            input.waits.remove(wait.id)
            return Effect.promise(() => input.page.clear(wait.tab, wait.id).catch(() => undefined))
          }),
        ),
      )
      const output = { outcome, tab: wait.tab }
      if (outcome !== "continued") return yield* fail(JSON.stringify(output))
      return { output, content: [{ type: "text" as const, text: JSON.stringify(output) }] }
    })
}

import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { Effect, Queue } from "effect"
import { limits } from "../browser-handoff/registry.js"
import type { Context } from "../context.js"
import { instanceID } from "../instance/index.js"
import { relayEndpoint } from "./adapters/browse-relay.js"
import { BrokerError, brokerError, sharedBroker, type BrokerEvent, type ResourceBroker } from "./broker.js"
import { makeBrowseResources } from "./browse.js"
import { blocking, refusal, returned } from "./lock.js"
import { knownSessions, present } from "./owners.js"
import { Resources } from "./rpc.js"

/**
 * Session resources: the simulators and emulators the rig gives to agents and the browser tabs agents use, shown and
 * controlled from the apps. The registry, locks and live streams live in the server's broker (`broker.ts`); this
 * Location exposes the `custom.resources` RPC, refuses agent commands on resources Alexandre controls, and relays the
 * broker's events. Specification: `docs/resources.md`.
 */
export const registerResources = Effect.fn("Resources.register")(function* (
  ctx: Omit<Plugin.Context, "storage"> & Pick<Context, "storage">,
  broker: ResourceBroker = sharedBroker(),
) {
  const instance = yield* instanceID(ctx.storage)
  // The rig records which server's session asked for a device.
  yield* ctx.shell.hook("create.before", (input) =>
    Effect.sync(() => {
      input.env.OPENCODE_INSTANCE_ID = instance
    }),
  )

  const call = <A>(run: () => A | Promise<A>) =>
    Effect.tryPromise({ try: async () => run(), catch: (error) => brokerError(error) })
  const sessions = knownSessions(ctx)
  const shown = (resource: Resources.Resource) => present(resource, sessions, instance, Date.now())

  const registration = yield* ctx.rpc
    .register(Resources.Definition, {
      list: (input, context) =>
        call(() => broker.list()).pipe(
          Effect.flatMap((resources) => Effect.forEach(resources, shown)),
          Effect.map((resources) => ({
            resources: input.sessionID
              ? resources.filter((resource) => resource.owner?.rootSessionID === input.sessionID)
              : resources,
          })),
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
      get: (input, context) =>
        call(() => broker.get(input.id)).pipe(
          Effect.flatMap(shown),
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
      snapshot: (input, context) =>
        call(() => broker.snapshot(input.id, input.maxWidth)).pipe(
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
      ticket: (input, context) =>
        call(() => broker.ticket(input.id, "view")).pipe(
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
      control: (input, context) =>
        Effect.gen(function* () {
          const result = yield* call(() => broker.control(input.id, input.action))
          const resource = yield* shown(result.resource)
          if (!result.token) return { resource }
          return { resource, ticket: yield* call(() => broker.ticket(input.id, "control")) }
        }).pipe(Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason }))),
      direct: (input, context) =>
        call(() => broker.direct(input.id, input.action)).pipe(
          Effect.map((ticket) => (ticket ? { ticket } : {})),
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
      // browse brings no tab to the front: `failed` makes the Mac app select the tab itself, through AppleScript.
      focus: (input, context) =>
        call(() => {
          if (broker.get(input.id).capabilities?.focus !== true)
            throw new BrokerError("unsupported", "This resource cannot be focused")
          throw new BrokerError("failed", "O browse não traz abas para a frente; o app seleciona a aba no Chrome.")
        }).pipe(Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason }))),
      stop: (_input, context) =>
        Effect.fail(
          context.error("unavailable", "The rig owns its devices; rig release gives one back", {
            reason: "unsupported",
          }),
        ),
      dismiss: (input, context) =>
        call(() => broker.remove(input.id)).pipe(
          Effect.as({}),
          Effect.mapError((error) => context.error("unavailable", error.message, { reason: error.reason })),
        ),
    })
    .pipe(Effect.orDie)

  const family = (sessionID: string) =>
    sessions(sessionID).pipe(Effect.map((known) => ({ root: known?.rootSessionID ?? sessionID })))

  // A session's browse resource (its tabs in this machine's browser): registered while agents use it, refused to
  // them while Alexandre controls it.
  const browse = makeBrowseResources({
    broker,
    family,
    scope: yield* Effect.scope,
    endpoint: () => relayEndpoint(),
    graceMs: limits.graceMs,
  })
  yield* ctx.tool.hook("execute.before", browse.before)
  yield* ctx.tool.hook("execute.after", browse.after)

  yield* ctx.tool.hook("execute.before", (event) =>
    Effect.gen(function* () {
      const command = shellCommand(event.tool, event.input)
      if (!command) return
      const lock = blocking(command, broker.locks(), event.sessionID)
      if (lock) return yield* new Tool.Error({ message: refusal(lock) })
    }),
  )

  // Each event reaches exactly one Location's plugin, which relays it.
  const events = yield* Queue.unbounded<BrokerEvent>()
  yield* Effect.acquireRelease(
    Effect.sync(() => broker.listen((event) => Queue.offerUnsafe(events, event))),
    (stop) => Effect.sync(stop),
  )
  const relay = (event: BrokerEvent) => {
    if (event.type === "changed")
      return registration.events
        .emit("changed", { ids: [...event.ids] })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("Resources changed event failed", { cause })))
    const owner = event.owner
    if (!owner || (owner.instanceID !== undefined && owner.instanceID !== instance)) return Effect.void
    return sessions(owner.sessionID).pipe(
      Effect.flatMap((known) =>
        known
          ? ctx.session.synthetic({
              sessionID: Session.ID.make(owner.sessionID),
              text: returned(event),
              resume: false,
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to tell the session about returned control", { id: event.id, cause }),
      ),
    )
  }
  yield* Queue.take(events).pipe(Effect.flatMap(relay), Effect.forever, Effect.forkScoped({ startImmediately: true }))
})

function shellCommand(tool: string, input: unknown) {
  if (tool !== "shell" || typeof input !== "object" || input === null || !("command" in input)) return undefined
  return typeof input.command === "string" ? input.command : undefined
}

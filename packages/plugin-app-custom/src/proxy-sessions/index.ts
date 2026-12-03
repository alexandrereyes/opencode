import type { Plugin } from "@opencode/plugin/effect"
import { Config, Effect, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

declare global {
  var opencodeCustomProxySessions: Set<string> | undefined
}

/**
 * Sessions whose removal is on its way to the proxy. A global slot, not module scope: the plugin loader evaluates
 * this module again for every Location, and every Location hears every session event.
 */
function sending() {
  globalThis.opencodeCustomProxySessions ??= new Set()
  return globalThis.opencodeCustomProxySessions
}

/**
 * Tells the LLM proxy that a session is gone, so its Antigravity worker drops the CLI conversation kept under that
 * session ID. Best effort and never fails: only the ID is sent, and the outcome is reported for the log alone.
 */
export const forget = Effect.fn("ProxySessions.forget")(function* (sessionID: string) {
  const url = yield* Config.String("OPENCODE_LLM_PROXY_URL").pipe(Config.withDefault(""), Effect.orDie)
  if (!url) return "unconfigured" as const
  const pending = sending()
  if (pending.has(sessionID)) return "shared" as const
  pending.add(sessionID)
  return yield* Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.del(
      `${url.replace(/\/$/, "")}/_admin/antigravity/sessions/${encodeURIComponent(sessionID)}`,
    )
    if (response.status >= 200 && response.status < 300) return "removed" as const
    // Proxies before the conversation store, or without the worker, have nothing to remove.
    if (response.status === 404) return "missing" as const
    return "failed" as const
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => "failed" as const),
    Effect.ensuring(Effect.sync(() => pending.delete(sessionID))),
    Effect.provide(FetchHttpClient.layer),
  )
})

/**
 * Forgets each deleted or archived session until this plugin instance unloads. Deleting a session publishes one event
 * per descendant, and so does the app's archive; a bare `session.update({ archived })` archives that session alone.
 */
export const registerProxySessions = (ctx: Pick<Plugin.Context, "event">) =>
  ctx.event.subscribe({ types: ["session.deleted", "session.archived"] }).pipe(
    Stream.runForEach((event) =>
      forget(event.data.sessionID).pipe(
        Effect.flatMap((outcome) =>
          Effect.logDebug("Proxy session removal", { sessionID: event.data.sessionID, outcome }),
        ),
        Effect.catchCause((cause) =>
          Effect.logDebug("Proxy session removal failed", { sessionID: event.data.sessionID, cause }),
        ),
      ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Proxy session subscription failed", { cause })),
    Effect.forkScoped({ startImmediately: true }),
  )

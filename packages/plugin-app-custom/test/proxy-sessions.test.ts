import { describe, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin/effect"
import { Event } from "@opencode/schema/event"
import { Session } from "@opencode/schema/session"
import { ConfigProvider, Effect, Fiber, PubSub, Stream } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../../core/test/lib/effect"
import { forget, registerProxySessions } from "../src/proxy-sessions"

type ServerEvent = Plugin.Context["event"]["subscribe"] extends () => Stream.Stream<infer A, infer _E, infer _R>
  ? A
  : never

// The plugin loader evaluates the plugin module again for every Location; a query string gives another evaluation.
const evaluate = (instance: string): Promise<{ readonly forget: typeof forget }> =>
  import(`../src/proxy-sessions/index.ts?${instance}`)

const proxy = (url: string) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OPENCODE_LLM_PROXY_URL: url } })))

const serve = (fetch: (request: Request) => Response | Promise<Response>) =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch })),
    (server) => Effect.sync(() => server.stop(true)),
  )

describe("proxy sessions", () => {
  it.live("asks the proxy to forget a session when it is deleted or archived, sending only its ID", () =>
    Effect.gen(function* () {
      const requests: { method: string; path: string; body: string }[] = []
      const both = Promise.withResolvers<void>()
      const server = yield* serve(async (request) => {
        requests.push({ method: request.method, path: new URL(request.url).pathname, body: await request.text() })
        if (requests.length === 2) both.resolve()
        return new Response(null, { status: 204 })
      })
      const bus = yield* PubSub.unbounded<ServerEvent>()
      const event = {
        subscribe: ((input?: { readonly types?: ReadonlyArray<string> }) =>
          Stream.fromPubSub(bus).pipe(
            Stream.filter((item) => !input?.types?.length || input.types.includes(item.type)),
          )) as Plugin.Context["event"]["subscribe"],
      }
      yield* registerProxySessions({ event }).pipe(proxy(server.url.toString()))
      yield* PubSub.publish(bus, {
        id: Event.ID.make("evt_proxy_sessions_renamed"),
        created: 50,
        type: "session.renamed",
        data: { sessionID: Session.ID.make("ses_proxy_renamed"), title: "Kept" },
      } as ServerEvent)
      yield* PubSub.publish(bus, {
        id: Event.ID.make("evt_proxy_sessions_deleted"),
        created: 100,
        type: "session.deleted",
        data: { sessionID: Session.ID.make("ses_proxy_deleted") },
      } as ServerEvent)
      yield* PubSub.publish(bus, {
        id: Event.ID.make("evt_proxy_sessions_archived"),
        created: 200,
        type: "session.archived",
        data: { sessionID: Session.ID.make("ses_proxy_archived") },
      } as ServerEvent)
      yield* Effect.promise(() => both.promise)
      expect(requests.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
        { method: "DELETE", path: "/_admin/antigravity/sessions/ses_proxy_archived", body: "" },
        { method: "DELETE", path: "/_admin/antigravity/sessions/ses_proxy_deleted", body: "" },
      ])
    }),
  )

  it.live("reports the proxy's answer without failing, and sends nothing when no proxy is configured", () =>
    Effect.gen(function* () {
      const paths: string[] = []
      const server = yield* serve((request) => {
        const path = new URL(request.url).pathname
        paths.push(path)
        if (path.endsWith("/ses_gone")) return new Response(null, { status: 204 })
        if (path.endsWith("/ses_old")) return new Response("missing", { status: 404 })
        return new Response("worker down", { status: 502 })
      })
      const closed = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) })
      const refused = closed.url.toString()
      closed.stop(true)
      expect(yield* forget("ses_gone").pipe(proxy(`${server.url}`))).toBe("removed")
      expect(yield* forget("ses_old").pipe(proxy(`${server.url}`))).toBe("missing")
      expect(yield* forget("ses_down").pipe(proxy(`${server.url}`))).toBe("failed")
      expect(yield* forget("ses a/b").pipe(proxy(`${server.url}`))).toBe("failed")
      expect(yield* forget("ses_refused").pipe(proxy(refused))).toBe("failed")
      expect(yield* forget("ses_unconfigured").pipe(proxy(""))).toBe("unconfigured")
      // The ID is one path segment whatever it contains.
      expect(paths).toEqual([
        "/_admin/antigravity/sessions/ses_gone",
        "/_admin/antigravity/sessions/ses_old",
        "/_admin/antigravity/sessions/ses_down",
        "/_admin/antigravity/sessions/ses%20a%2Fb",
      ])
    }),
  )

  it.effect(
    "gives up on a silent proxy after five seconds, and Locations hearing the same event send one request",
    () =>
      Effect.gen(function* () {
        const requests: string[] = []
        const arrived = Promise.withResolvers<void>()
        const server = yield* serve((request) => {
          requests.push(new URL(request.url).pathname)
          arrived.resolve()
          return new Promise<Response>(() => {})
        })
        const other = yield* Effect.promise(() => evaluate("other"))
        const first = yield* forget("ses_silent").pipe(
          proxy(server.url.toString()),
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Effect.promise(() => arrived.promise)
        expect(yield* other.forget("ses_silent").pipe(proxy(server.url.toString()))).toBe("shared")
        yield* TestClock.adjust("5 seconds")
        expect(yield* Fiber.join(first)).toBe("failed")
        expect(requests).toEqual(["/_admin/antigravity/sessions/ses_silent"])
      }),
  )
})

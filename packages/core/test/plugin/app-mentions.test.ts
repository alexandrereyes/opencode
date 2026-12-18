import path from "node:path"
import { describe, expect } from "bun:test"
import AppMentionsPlugin from "../../../plugin-app-custom/src/index"
import { AppMentions } from "../../../plugin-app-custom/src/rpc"
import { EnvironmentHost } from "@opencode/core/environment/host"
import { Mcp } from "@opencode/core/mcp/index"
import { McpPool } from "@opencode/core/mcp/pool"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { PluginHost } from "@opencode/core/plugin/host"
import { Rpc } from "@opencode/core/rpc"
import { Plugin } from "@opencode/plugin"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Effect, Fiber, Latch, Layer, Ref, Stream } from "effect"
import { TestClock } from "effect/testing"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../lib/effect"
import { hostEnvironmentLayer } from "../fixture/environment"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const mcp = (options?: {
  readonly missing?: boolean
  readonly error?: boolean
  readonly native?: "connected" | "disabled" | "failed"
  readonly callTool?: Mcp.Interface["callTool"]
}) =>
  Mcp.Service.of({
    transform: () => Effect.die("unused mcp.transform"),
    reload: () => Effect.die("unused mcp.reload"),
    servers: () =>
      Effect.succeed([
        ...(options?.missing
          ? []
          : [{ name: Mcp.ServerName.make("codex-computer-use"), status: { status: "connected" as const } }]),
        ...(options?.native
          ? [
              {
                name: Mcp.ServerName.make(AppMentions.SafariDevTools.server),
                status:
                  options.native === "failed"
                    ? { status: "failed" as const, error: "fixture failure" }
                    : { status: options.native },
              },
            ]
          : []),
      ]),
    add: () => Effect.die("unused mcp.add"),
    attach: () => Effect.die("unused mcp.attach"),
    connect: () => Effect.die("unused mcp.connect"),
    disconnect: () => Effect.die("unused mcp.disconnect"),
    remove: () => Effect.die("unused mcp.remove"),
    tools: () => Effect.succeed([]),
    callTool:
      options?.callTool ??
      ((input) =>
        Effect.succeed({
          server: Mcp.ServerName.make(input.server),
          tool: input.name,
          isError: options?.error ?? false,
          blocks: [],
          content: [
            {
              type: "text",
              text: "Safari — com.apple.Safari [running]\nSafari — com.apple.Safari [running]",
            },
          ],
        })),
    instructions: () => Effect.succeed([]),
    prompts: () => Effect.succeed([]),
    prompt: () => Effect.undefined,
    resourceCatalog: () => Effect.succeed(Mcp.ResourceCatalog.make({ resources: [], templates: [] })),
    resources: () => Effect.succeed(Mcp.ResourceCatalog.make({ resources: [], templates: [] })),
    readResource: () => Effect.undefined,
    skills: () => Effect.succeed([]),
    readSkill: () => Effect.die("unused mcp.readSkill"),
    getSkill: () => Effect.die("unused mcp.getSkill"),
    follow: () => Stream.die("unused mcp.follow"),
    awaitStartup: () => Effect.void,
    events: () => Effect.die("unused mcp.events"),
    subscribe: () => Effect.die("unused mcp.subscribe"),
    unsubscribe: () => Effect.die("unused mcp.unsubscribe"),
    subscriptions: () => Effect.succeed([]),
  })

const call = Effect.fn(function* (service: Mcp.Interface, input: { enabled?: string[] } = {}) {
  const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
    Effect.provideService(Mcp.Service, service),
  )
  yield* AppMentionsPlugin.effect(host)
  const rpc = yield* Rpc.Service
  return yield* rpc.client(AppMentions.Definition).list(input)
})

const withFixtureMcp = <A, E, R>(run: (service: Mcp.Interface) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const service = yield* Mcp.Service
    yield* service.add(
      "codex-computer-use",
      new ConfigMCP.Local({
        type: "local",
        command: [
          process.execPath,
          path.join(import.meta.dir, "../../../plugin-app-custom/test/fixture/mcp-server.ts"),
        ],
      }),
    )
    yield* service.callTool({ server: "codex-computer-use", name: "list_apps" })
    return yield* run(service)
  }).pipe(
    Effect.provide(Mcp.layer()),
    Effect.provide(
      McpPool.layer.pipe(
        Layer.provide(LayerNode.compile(CrossSpawnSpawner.node)),
        Layer.provide(LayerNode.compile(EnvironmentHost.node)),
      ),
    ),
    Effect.provide(hostEnvironmentLayer),
  )

describe("app mentions plugin integration", () => {
  it.live("runs the real plugin through PluginHost, RPC, and a fixture MCP server", () =>
    Effect.gen(function* () {
      expect(yield* withFixtureMcp(call)).toEqual({
        apps: [
          {
            server: "codex-computer-use",
            name: "Safari",
            bundleID: "com.apple.Safari",
            running: true,
          },
        ],
      })
    }),
  )

  it.effect("returns an empty list for missing servers and MCP error results", () =>
    Effect.gen(function* () {
      expect(yield* call(mcp({ missing: true }))).toEqual({ apps: [] })
      expect(yield* call(mcp({ error: true }))).toEqual({ apps: [] })
      expect(
        yield* call(
          mcp({
            callTool: () =>
              Effect.fail(
                new Mcp.ToolCallError({
                  server: Mcp.ServerName.make("codex-computer-use"),
                  tool: "list_apps",
                  message: "fixture failure",
                }),
              ),
          }),
        ),
      ).toEqual({ apps: [] })
    }),
  )

  it.effect("discovers native Safari independently from computer use", () =>
    Effect.gen(function* () {
      const safari = {
        server: "safari-devtools",
        name: "Safari DevTools",
        bundleID: "mcp.safari-devtools",
        running: false,
      }
      expect(yield* call(mcp({ missing: true, native: "connected" }))).toEqual({ apps: [safari] })
      expect(yield* call(mcp())).toEqual({
        apps: [
          {
            server: "codex-computer-use",
            name: "Safari",
            bundleID: "com.apple.Safari",
            running: true,
          },
        ],
      })
      expect(yield* call(mcp({ native: "connected" }))).toEqual({
        apps: [
          safari,
          {
            server: "codex-computer-use",
            name: "Safari",
            bundleID: "com.apple.Safari",
            running: true,
          },
        ],
      })
      expect(yield* call(mcp({ missing: true, native: "disabled" }))).toEqual({ apps: [] })
      expect(yield* call(mcp({ missing: true, native: "failed" }))).toEqual({ apps: [] })
    }),
  )

  it.effect("lists servers a client will enable before its Location connects them", () =>
    Effect.gen(function* () {
      const safari = {
        server: "safari-devtools",
        name: "Safari DevTools",
        bundleID: "mcp.safari-devtools",
        running: false,
      }
      const calls = yield* Ref.make(0)
      const listing = mcp({
        callTool: (input) =>
          Ref.update(calls, (count) => count + 1).pipe(
            Effect.as({
              server: Mcp.ServerName.make(input.server),
              tool: input.name,
              isError: false,
              blocks: [],
              content: [{ type: "text" as const, text: "Notes — com.apple.Notes [running]" }],
            }),
          ),
      })
      expect(yield* call(listing, { enabled: [] })).toEqual({ apps: [] })
      expect(yield* Ref.get(calls)).toBe(0)
      const notes = { server: "codex-computer-use", name: "Notes", bundleID: "com.apple.Notes", running: true }
      expect(yield* call(listing)).toEqual({ apps: [notes] })
      expect(yield* Ref.get(calls)).toBe(1)
      expect(
        yield* call(mcp({ missing: true, native: "disabled" }), { enabled: ["codex-computer-use", "safari-devtools"] }),
      ).toEqual({ apps: [safari, notes] })
      expect(yield* call(mcp({ missing: true, native: "connected" }), { enabled: ["safari-devtools"] })).toEqual({
        apps: [safari],
      })
    }),
  )

  it.effect("keeps native Safari when computer-use discovery fails", () =>
    Effect.gen(function* () {
      const result = yield* call(mcp({ native: "connected", error: true }))
      expect(result.apps).toEqual([
        {
          server: "safari-devtools",
          name: "Safari DevTools",
          bundleID: "mcp.safari-devtools",
          running: false,
        },
      ])
    }),
  )

  it.effect("times out official discovery after thirty seconds and cancels the MCP call", () =>
    Effect.gen(function* () {
      const interrupted = yield* Ref.make(false)
      const pending = yield* call(
        mcp({ callTool: () => Effect.never.pipe(Effect.ensuring(Ref.set(interrupted, true))) }),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("30 seconds")
      expect(yield* Fiber.join(pending)).toEqual({ apps: [] })
      expect(yield* Ref.get(interrupted)).toBe(true)
    }),
  )

  it.effect("interrupts Effect MCP calls", () =>
    Effect.gen(function* () {
      const interrupted = yield* Ref.make(false)
      const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
        Effect.provideService(
          Mcp.Service,
          mcp({ callTool: () => Effect.never.pipe(Effect.ensuring(Ref.set(interrupted, true))) }),
        ),
      )
      const fiber = yield* host.mcp
        .callTool({ server: "codex-computer-use", name: "list_apps" })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Fiber.interrupt(fiber)
      expect(yield* Ref.get(interrupted)).toBe(true)
    }),
  )

  it.effect("exposes generic structured MCP results and plugin-owned errors", () =>
    Effect.gen(function* () {
      const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
        Effect.provideService(
          Mcp.Service,
          mcp({
            callTool: (input) =>
              Effect.succeed({
                server: Mcp.ServerName.make(input.server),
                tool: input.name,
                isError: false,
                structured: { count: 2 },
                blocks: [],
                content: [],
              }),
          }),
        ),
      )
      expect(yield* host.mcp.callTool({ server: "fixture", name: "structured" })).toMatchObject({
        server: "fixture",
        tool: "structured",
        isError: false,
        structured: { count: 2 },
      })

      const failure = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
        Effect.provideService(
          Mcp.Service,
          mcp({ callTool: () => Effect.fail(new Mcp.NotFoundError({ server: Mcp.ServerName.make("missing") })) }),
        ),
        Effect.flatMap((context) => context.mcp.callTool({ server: "missing", name: "tool" })),
        Effect.flip,
      )
      expect(failure).toMatchObject({
        _tag: "Plugin.MCP.CallToolError",
        server: "missing",
        tool: "tool",
        message: "MCP server not found: missing",
      })
    }),
  )

  it.effect("propagates Promise AbortSignals through the adapter", () =>
    Effect.gen(function* () {
      const interrupted = yield* Ref.make(false)
      const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
        Effect.provideService(
          Mcp.Service,
          mcp({ callTool: () => Effect.never.pipe(Effect.ensuring(Ref.set(interrupted, true))) }),
        ),
      )
      const plugin = fromPromise(
        Plugin.define({
          id: "test.promise-mcp-cancellation",
          setup: async (ctx) => {
            const controller = new AbortController()
            const pending = ctx.mcp.callTool(
              { server: "codex-computer-use", name: "list_apps" },
              { signal: controller.signal },
            )
            controller.abort()
            await pending.catch(() => undefined)
          },
        }),
      )
      yield* plugin.effect(host)
      expect(yield* Ref.get(interrupted)).toBe(true)
    }),
  )

  it.effect("cancels pending Promise MCP calls when the plugin scope closes", () =>
    Effect.gen(function* () {
      const started = yield* Latch.make()
      const interrupted = yield* Ref.make(false)
      const cleaned = yield* Ref.make(false)
      const host = yield* PluginHost.make({ list: () => Effect.succeed([]) }, "test").pipe(
        Effect.provideService(
          Mcp.Service,
          mcp({
            callTool: () =>
              Effect.gen(function* () {
                yield* started.open
                return yield* Effect.never
              }).pipe(Effect.ensuring(Ref.set(interrupted, true))),
          }),
        ),
      )
      const plugin = fromPromise(
        Plugin.define({
          id: "test.promise-mcp-unload",
          setup: async (ctx) => {
            const pending = ctx.mcp.callTool({ server: "codex-computer-use", name: "list_apps" }).catch(() => undefined)
            await Effect.runPromise(started.await)
            return async () => {
              await pending
              await Effect.runPromise(Ref.set(cleaned, true))
            }
          },
        }),
      )
      yield* plugin.effect(host).pipe(Effect.scoped)
      expect(yield* Ref.get(interrupted)).toBe(true)
      expect(yield* Ref.get(cleaned)).toBe(true)
    }),
  )
})

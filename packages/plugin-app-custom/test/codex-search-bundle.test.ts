import path from "node:path"
import { expect } from "bun:test"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Plugin } from "@opencode/core/plugin"
import { PluginModule } from "@opencode/core/plugin/module"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { ConfigProvider, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { toolIdentity } from "../../core/test/lib/tool"
import { PluginTestLayer } from "../../core/test/plugin/fixture"

testEffect(PluginTestLayer).live("the release bundle decodes search commands in direct and Code Mode calls", () =>
  Effect.gen(function* () {
    // The release and host have separate copies of Effect. Importing the source shares a runtime and misses this.
    const build = yield* tmpdirScoped()
    const result = yield* Effect.promise(() =>
      Bun.build({
        entrypoints: [path.join(import.meta.dir, "../../cli/script/custom-plugin.ts")],
        outdir: build.path,
        naming: "index.js",
        target: "bun",
        minify: true,
      }),
    )
    expect(result.success).toBe(true)
    const modules = yield* PluginModule.make().pipe(Effect.provide(Watcher.testLayer))
    const custom = yield* modules.load({ type: "add", target: build.path, options: {} })
    if ("pending" in custom || "blocked" in custom) throw new Error("Custom plugin was not loaded")
    const requests: unknown[] = []
    using server = Bun.serve({
      port: 0,
      async fetch(request) {
        const data = await request.json()
        requests.push(data.commands)
        return Response.json({ output: "Search response" })
      },
    })
    const env = { OPENCODE_LLM_PROXY_URL: server.url.href, OPENCODE_WATCH_GATEWAY_PORT: "0" }
    const plugins = yield* Plugin.Service
    yield* plugins.activate([
      {
        ...custom,
        effect: (ctx) => custom.effect(ctx).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
      },
      {
        id: "test.selection",
        revision: "test",
        effect: (ctx) => ctx.websearch.transform((editor) => editor.default.set("codex")).pipe(Effect.asVoid),
      },
    ])
    const registry = yield* Tool.Service
    yield* registry
      .list()
      .pipe(
        Effect.repeat({ until: (tools) => tools.some((tool) => tool.id === "codex_search") }),
        Effect.timeout("2 seconds"),
      )
    const context = { ...toolIdentity, sessionID: Session.ID.make("ses_bundle_search") }
    const direct = yield* registry.snapshot(
      PermissionPolicy.fromRules([{ action: "execute", resource: "*", effect: "deny" }]),
    )
    const image = yield* direct.execute({
      ...context,
      call: {
        type: "tool-call",
        id: "images",
        name: "codex_search",
        input: { command: { kind: "image_query", q: "forest" } },
      },
    })
    expect(image.output).toEqual({ text: "Search response", sources: [] })
    const catalog = yield* registry.snapshot()
    const input = { command: { kind: "open", url: "https://example.org/doc.pdf" }, response_length: "short" }
    const page = yield* catalog.execute({
      ...context,
      call: {
        type: "tool-call",
        id: "page",
        name: "execute",
        input: { code: `return await tools.codex.search(${JSON.stringify(input)})` },
      },
    })
    expect(page.output).toEqual({
      output: JSON.stringify({ text: "Search response", sources: [] }),
      files: [],
      toolCalls: [{ tool: "codex.search", status: "completed", input }],
    })
    expect(requests).toEqual([
      { image_query: [{ q: "forest" }], response_length: "medium" },
      { open: [{ ref_id: "https://example.org/doc.pdf" }], response_length: "short" },
    ])
  }),
)

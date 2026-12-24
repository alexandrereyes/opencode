import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { State } from "@opencode/core/state"
import { Tool } from "@opencode/core/tool"
import { execute } from "@opencode/core/tool/runtime"
import { WebSearch } from "@opencode/core/websearch"
import type { WebSearchDefinition } from "@opencode/plugin/effect/websearch"
import type { AssertInput } from "@opencode/plugin/permission"
import { Agent } from "@opencode/schema/agent"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { ConfigProvider, Deferred, Effect, Fiber } from "effect"
import { HttpClientError } from "effect/http"
import { codeModeListings, toolDefinitions, toolNodeReplacements } from "../../core/test/lib/tool"
import { TestWebSearch } from "../../core/test/lib/websearch"
import { webSearchHost } from "../../core/test/plugin/host"
import { registerCodexSearch, search } from "../src/codex-search"

const call: Tool.Context = {
  sessionID: Session.ID.make("ses_lookup"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_lookup"),
  id: Tool.CallID.make("lookup"),
  progress: () => Effect.void,
  tool: { call: () => Effect.die("Unexpected nested tool call") },
}

function capture(tools: Tool.Info[]): Parameters<typeof registerCodexSearch>[0]["tool"] {
  return {
    reload: () => Effect.void,
    transform: (callback) =>
      Effect.sync(() => {
        callback({
          add: (tool) => tools.push(tool),
          list: () => [],
          get: () => undefined,
          remove: () => {},
          update: () => {},
          namespace: () => {},
        })
        return { dispose: Effect.void }
      }),
  }
}

async function registered(
  env: Record<string, string>,
  options: { selection?: string; deny?: string; assertions?: AssertInput[] } = {},
) {
  const providers: WebSearchDefinition[] = []
  const defaults: (string | false)[] = []
  const tools: Tool.Info[] = []
  await Effect.runPromise(
    registerCodexSearch({
      tool: capture(tools),
      permission: {
        assert: (input) => {
          options.assertions?.push(input)
          return input.action === options.deny
            ? Effect.fail(new Tool.Error({ message: `Denied ${input.action}: ${input.resources.join()}` }))
            : Effect.void
        },
      },
      websearch: {
        providers: () =>
          Effect.succeed({
            location: { directory: AbsolutePath.make("/workspace") },
            data: providers.map(({ id, name }) => ({ id: WebSearch.ID.make(id), name })),
          }),
        transform: (callback) =>
          Effect.sync(() => {
            callback({
              add: (provider) => providers.push(provider),
              default: { get: () => options.selection ?? "codex", set: (value) => defaults.push(value) },
            })
            return { dispose: Effect.void }
          }),
      },
    }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))), Effect.scoped),
  )
  return { providers, defaults, tools }
}

describe("Codex Search", () => {
  test("is opt-in through the existing proxy environment and does not override the selected provider", async () => {
    expect(await registered({})).toEqual({ providers: [], defaults: [], tools: [] })
    expect(await registered({ OPENCODE_LLM_PROXY_URL: "  " })).toEqual({ providers: [], defaults: [], tools: [] })
    const result = await registered({ OPENCODE_LLM_PROXY_URL: "http://proxy.test" }, { selection: "other" })
    expect(result.providers.map(({ id, name }) => ({ id, name }))).toEqual([{ id: "codex", name: "Codex Search" }])
    expect(result.tools).toEqual([])
    expect(result.defaults).toEqual([])
  })

  test.each([
    [
      "image_query",
      { q: "forest" },
      { image_query: [{ q: "forest" }] },
      "https://example.org/tree.jpg — Oak tree in a forest",
      "short",
      1000,
    ],
    [
      "image_query",
      { q: "forest", domains: ["example.org"], recency: 4 },
      { image_query: [{ q: "forest", domains: ["example.org"], recency: 4 }] },
      "Empty search results\nNo results were found for the provided queries",
      "long",
      4000,
    ],
    [
      "search_query",
      { q: "news", recency: 7, domains: ["example.org"] },
      { search_query: [{ q: "news", recency: 7, domains: ["example.org"] }] },
      "News",
      "short",
      1500,
    ],
    [
      "open",
      { url: "https://example.org/doc#section", lineno: 39 },
      { open: [{ ref_id: "https://example.org/doc", lineno: 39 }] },
      "citeturn0view0 https://example.org/doc\nL39: oaks",
      "long",
      6000,
    ],
    [
      "find",
      { url: "https://example.org/doc", pattern: "oaks" },
      { find: [{ ref_id: "https://example.org/doc", pattern: "oaks" }] },
      "citeturn0view1 https://example.org/doc\nL17: oaks",
      "medium",
      2000,
    ],
    [
      "weather",
      { location: "City", duration: 3 },
      { weather: [{ location: "City", start: null, duration: 3 }] },
      "citeturn0forecast0 Cloudy",
      "short",
      1000,
    ],
    [
      "finance",
      { ticker: "ABC", type: "crypto", market: "" },
      { finance: [{ ticker: "ABC", type: "crypto", market: "" }] },
      "ABC: 35",
      "short",
      500,
    ],
    [
      "sports",
      { fn: "standings", league: "nba", team: "ABC" },
      {
        sports: [
          {
            tool: "sports",
            fn: "standings",
            league: "nba",
            team: "ABC",
            opponent: null,
            date_from: null,
            date_to: null,
            num_games: null,
            locale: null,
          },
        ],
      },
      "ABC: 3",
      "short",
      1000,
    ],
  ] as const)("preserves text and budget for %s", async (kind, args, expected, output, length, tokens) => {
    const requests: unknown[] = []
    const billing: (string | null)[] = []
    using server = Bun.serve({
      port: 0,
      async fetch(request) {
        billing.push(request.headers.get("X-LLM-Proxy-Billing"))
        requests.push(await request.json())
        return Response.json({ output, results: [], encrypted_output: "private-ciphertext" })
      },
    })
    const { tools } = await registered({ OPENCODE_LLM_PROXY_URL: server.url.href, OPENCODE_CODEX_SEARCH_MODEL: "test" })
    const input = { command: { kind, ...args }, response_length: length }
    const result = await Effect.runPromise(execute(tools[0], input, { ...call, codemode: true }))
    expect(billing).toEqual(["subscription"])
    expect(result.output).toEqual({ text: output, sources: [] })
    expect(JSON.stringify(result)).not.toContain("private-ciphertext")
    expect(requests).toEqual([
      {
        id: expect.any(String),
        model: "test",
        commands: { ...expected, response_length: length },
        settings: { external_web_access: true },
        max_output_tokens: tokens,
      },
    ])
  })

  test("literature uses the capable model once and reports unavailable access without exposing the body", async () => {
    const requests: unknown[] = []
    using server = Bun.serve({
      port: 0,
      async fetch(request) {
        requests.push({ billing: request.headers.get("X-LLM-Proxy-Billing"), body: await request.json() })
        return Response.json({ detail: "Literature search is unavailable.", internal: "private" }, { status: 403 })
      },
    })
    const { tools } = await registered({ OPENCODE_LLM_PROXY_URL: server.url.href, OPENCODE_CODEX_SEARCH_MODEL: "test" })
    const input = { command: { kind: "literature_search_query", q: "ecology" } }
    const error = await Effect.runPromise(execute(tools[0], input, call).pipe(Effect.flip))
    expect(error.message).toContain("403")
    expect(error.message).toContain("search_query")
    expect(error.message).not.toContain("private")
    expect(requests).toEqual([
      {
        billing: "subscription",
        body: {
          id: expect.any(String),
          model: "gpt-6.3-astra",
          commands: { literature_search_query: [{ q: "ecology" }], response_length: "medium" },
          settings: { external_web_access: true },
          max_output_tokens: 3000,
        },
      },
    ])
  })

  test("authorizes only the sanitized PDF URL and never saves a wildcard pattern", async () => {
    const url = "https://example.org/doc*.pdf?section=a%20b"
    const input = {
      command: {
        kind: "open",
        url: `${url}&access%5Ftoken=private&X-Amz-Signature=private&API_KEY=private#private`,
        lineno: 0,
      },
    }
    const assertions: AssertInput[] = []
    const requests: unknown[] = []
    using server = Bun.serve({
      port: 0,
      async fetch(request) {
        requests.push(await request.json())
        return Response.json({ output: "L0@P0: PDF text", results: [{ type: "text_result", url }] })
      },
    })
    const { tools } = await registered({ OPENCODE_LLM_PROXY_URL: server.url.href }, { assertions })
    const result = await Effect.runPromise(execute(tools[0], input, call))
    expect(result.output).toEqual({ text: "L0@P0: PDF text", sources: [{ url }] })
    expect(assertions.map(({ action, resources, save }) => ({ action, resources, save }))).toEqual([
      { action: "websearch", resources: [url], save: [] },
      { action: "webfetch", resources: [url], save: [] },
    ])
    expect(requests).toEqual([
      expect.objectContaining({ commands: { open: [{ ref_id: url, lineno: 0 }], response_length: "medium" } }),
    ])
    expect(JSON.stringify({ requests, assertions })).not.toContain("private")
  })

  test("discovery and captured tools follow explicit selection and policy across websearch reloads", async () => {
    const requests: string[] = []
    using server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(request.url)
        return Response.json({ output: "Cloudy" })
      },
    })
    const env = { OPENCODE_LLM_PROXY_URL: server.url.href }
    await Effect.runPromise(
      Effect.gen(function* () {
        const websearch = yield* WebSearch.Service
        const registry = yield* Tool.Service
        const selected: { value: string | false | undefined } = { value: "codex" }
        const asked = yield* Deferred.make<void>()
        const allowed = yield* Deferred.make<void>()
        const visible = (expected: boolean) =>
          registry
            .list()
            .pipe(
              Effect.repeat({ until: (tools) => tools.some((tool) => tool.id === "codex_search") === expected }),
              Effect.timeout("2 seconds"),
            )
        yield* State.batch(
          Effect.gen(function* () {
            yield* registerCodexSearch({
              websearch: webSearchHost(websearch),
              tool: registry,
              permission: {
                assert: ({ action }) =>
                  action === "webfetch"
                    ? Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(allowed)))
                    : Effect.void,
              },
            })
            yield* websearch.transform((editor) => {
              if (selected.value !== undefined)
                editor.default.set(selected.value === false ? false : WebSearch.ID.make(selected.value))
            })
          }),
        )
        const tool = (yield* visible(true)).find((item) => item.id === "codex_search")!
        const catalog = yield* registry.snapshot()
        const listing = codeModeListings(catalog.codeModeCatalog!).find((item) => item.path === "codex.search")
        expect(listing?.line).toContain("image_query")
        const direct = yield* toolDefinitions(registry, [{ action: "execute", resource: "*", effect: "deny" }])
        expect(direct.map((item) => item.name)).toContain("codex_search")
        const lookup = () => execute(tool, { command: { kind: "weather", location: "City" } }, call)
        expect((yield* lookup()).content).toEqual([{ type: "text", text: "Cloudy" }])
        const pending = yield* execute(tool, { command: { kind: "open", url: "https://example.org/doc" } }, call).pipe(
          Effect.result,
          Effect.forkChild,
        )
        yield* Deferred.await(asked).pipe(Effect.timeout("2 seconds"))
        for (const value of [false, "random", "other", undefined] as const) {
          selected.value = value
          yield* websearch.reload()
          expect((yield* lookup().pipe(Effect.result))._tag).toBe("Failure")
          yield* visible(false)
        }
        yield* Deferred.succeed(allowed, undefined)
        expect((yield* Fiber.join(pending))._tag).toBe("Failure")
        selected.value = "codex"
        yield* websearch.reload()
        yield* visible(true)
        yield* websearch.transform((editor) => editor.remove(WebSearch.ID.make("codex")))
        expect((yield* lookup().pipe(Effect.result))._tag).toBe("Failure")
        yield* visible(false)
      }).pipe(
        Effect.scoped,
        Effect.provide(AppNodeBuilder.build(Tool.node, toolNodeReplacements())),
        Effect.provide(TestWebSearch.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      ),
    )
    expect(requests).toHaveLength(1)
  })

  test("rejects service diagnostics even with HTTP 200 and a source URL", async () => {
    using server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          output: "Error parsing function call: private details",
          results: [{ url: "https://example.org/" }],
        }),
    })
    const { tools } = await registered({ OPENCODE_LLM_PROXY_URL: server.url.href })
    const input = { command: { kind: "literature_search_query", q: "ecology" } }
    const error = await Effect.runPromise(execute(tools[0], input, call).pipe(Effect.flip))
    expect(error.message).toContain("rejected")
    expect(error.message).not.toContain("private details")
  })

  test("keeps a source whose title starts with Error and returns only documented metadata", async () => {
    const url = "https://example.org/article"
    const title = "Error: a measurement guide"
    const text = `${title} (${url})\nciteturn0search0 Full text`
    using server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          output: text,
          results: [{ url, title, snippet: "Preview", encrypted_output: "private" }],
          encrypted_output: "private",
        }),
    })
    const { tools } = await registered({ OPENCODE_LLM_PROXY_URL: server.url.href })
    const result = await Effect.runPromise(execute(tools[0], { command: { kind: "search_query", q: "error" } }, call))
    expect(result.output).toEqual({ text, sources: [{ url, title, snippet: "Preview" }] })
    expect(JSON.stringify(result)).not.toContain("private")
  })

  test("rejects opaque clicks, denied URLs and foreign references before sending anything", async () => {
    const requests: string[] = []
    using server = Bun.serve({
      port: 0,
      fetch(request) {
        requests.push(request.url)
        return Response.json({ output: "Unexpected" })
      },
    })
    const env = { OPENCODE_LLM_PROXY_URL: server.url.href }
    const page = { kind: "open", url: "https://example.org/doc" }
    for (const [command, options, reason] of [
      [{ kind: "click", url: "https://example.org/page", id: 7 }, {}, "Invalid arguments"],
      [{ kind: "image_query", q: "forest" }, { deny: "websearch" }, "Denied websearch: forest"],
      [page, { deny: "webfetch" }, "Denied webfetch: https://example.org/doc"],
      ...[
        "turn0view1",
        "file:///private",
        "http://127.0.0.1",
        "https://user@example.org",
        "https://a.localhost",
        "http://[::1]",
      ].map((url) => [{ ...page, url }, {}, "public HTTP"] as const),
    ] as const) {
      const { tools } = await registered(env, options)
      const error = await Effect.runPromise(execute(tools[0], { command }, call).pipe(Effect.flip))
      expect(error.message).toContain(reason)
    }
    expect(requests).toEqual([])
  })

  test("sends only the query in live mode, uses the configured model, and gives each request a fresh ID", async () => {
    const requests: Record<string, unknown>[] = []
    const billing: (string | null)[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe("/backend-api/codex/alpha/search")
        expect(request.method).toBe("POST")
        billing.push(request.headers.get("X-LLM-Proxy-Billing"))
        expect(request.headers.get("authorization")).toBeNull()
        expect(request.headers.get("cookie")).toBeNull()
        requests.push(await request.json())
        return Response.json({ output: "", results: [] })
      },
    })
    try {
      const { providers } = await registered({
        OPENCODE_LLM_PROXY_URL: `${server.url}//`,
        OPENCODE_CODEX_SEARCH_MODEL: "search-model",
      })
      await Effect.runPromise(providers[0].execute({ query: "Effect docs" }))
      await Effect.runPromise(providers[0].execute({ query: "Effect docs" }))
      expect(billing).toEqual(["subscription", "subscription"])
      expect(requests).toHaveLength(2)
      expect(requests[0]).toEqual({
        id: expect.stringMatching(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/),
        model: "search-model",
        commands: { search_query: [{ q: "Effect docs" }], response_length: "medium" },
        settings: { external_web_access: true },
        max_output_tokens: 6000,
      })
      expect(requests[0].id).not.toBe(requests[1].id)
    } finally {
      server.stop(true)
    }
  })

  test("preserves full text and citations, adds text-only sources, and never returns encrypted data", async () => {
    const output = [
      "Effect (https://effect.website)",
      "citeturn0search0 Full article text, longer than the snippet.",
      "-".repeat(80),
      "Other source (https://example.com/other)",
      "citeturn0search1 Another article.",
    ].join("\n")
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          output,
          encrypted_output: "private-ciphertext",
          results: [
            { type: "text_result", url: "https://effect.website", title: "Effect docs", snippet: "Short snippet" },
            { type: "text_result", url: "https://effect.website", title: "Duplicate" },
            { type: "future_result", opaque: "private-value" },
            { url: "javascript:alert(1)" },
            { url: "file:///private/file" },
            { url: "https://" },
          ],
        }),
    })
    try {
      const result = await Effect.runPromise(search(server.url.toString(), "Effect"))
      expect(result).toEqual([
        { url: "https://effect.website", title: "Effect docs", content: output, time: {} },
        { url: "https://example.com/other", title: "Other source", time: {} },
      ])
      expect(JSON.stringify(result)).not.toContain("private-")
    } finally {
      server.stop(true)
    }
  })

  test.each([{ results: undefined }, { results: null }, { results: [] }])(
    "supports output-only responses with results %p",
    async ({ results }) => {
      const output = "Official docs (https://example.com/docs)\r\nFull document"
      const server = Bun.serve({ port: 0, fetch: () => Response.json({ output, results }) })
      try {
        expect(await Effect.runPromise(search(server.url.toString(), "docs"))).toEqual([
          { url: "https://example.com/docs", title: "Official docs", content: output, time: {} },
        ])
      } finally {
        server.stop(true)
      }
    },
  )

  test("keeps structured snippets when no text output is returned", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ output: "", results: [{ url: "https://example.com", snippet: "Excerpt" }] }),
    })
    try {
      expect(await Effect.runPromise(search(server.url.toString(), "docs"))).toEqual([
        { url: "https://example.com", content: "Excerpt", time: {} },
      ])
    } finally {
      server.stop(true)
    }
  })

  test.each(["", "No results found.", "Empty search results\nNo results were found for the provided queries"])(
    "returns an empty list for genuine empty results: %p",
    async (output) => {
      using server = Bun.serve({ port: 0, fetch: () => Response.json({ output, results: [] }) })
      expect(await Effect.runPromise(search(server.url.toString(), "unmatched"))).toEqual([])
    },
  )

  test.each([
    { output: "Error parsing function call: invalid commands", results: [] },
    { output: "Unexpected upstream response", results: [] },
    { output: 12, results: [] },
    { output: "", results: "malformed" },
  ])("does not mistake malformed or error payloads for empty results: %p", async (data) => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json(data) })
    try {
      const result = await Effect.runPromise(search(server.url.toString(), "docs").pipe(Effect.result))
      expect(result._tag).toBe("Failure")
    } finally {
      server.stop(true)
    }
  })

  test.each([307, 401, 429, 500])(
    "preserves HTTP %i for native provider selection without retrying or following redirects",
    async (status) => {
      const requests: string[] = []
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          requests.push(request.url)
          return new Response("private upstream error", {
            status,
            headers: { "Retry-After": "10", Location: "/other" },
          })
        },
      })
      try {
        const result = await Effect.runPromise(search(server.url.toString(), "docs").pipe(Effect.flip))
        expect(HttpClientError.isHttpClientError(result)).toBe(true)
        if (HttpClientError.isHttpClientError(result)) {
          expect(result.response?.status).toBe(status)
          expect(result.response?.headers["retry-after"]).toBe("10")
        }
        expect(requests).toHaveLength(1)
      } finally {
        server.stop(true)
      }
    },
  )

  test("reports invalid JSON as a failure", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("not JSON") })
    try {
      expect((await Effect.runPromise(search(server.url.toString(), "docs").pipe(Effect.result)))._tag).toBe("Failure")
    } finally {
      server.stop(true)
    }
  })

  test("reports an unavailable proxy without returning empty results", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response() })
    const url = server.url.toString()
    server.stop(true)
    const result = await Effect.runPromise(search(url, "docs").pipe(Effect.flip))
    expect(HttpClientError.isHttpClientError(result)).toBe(true)
  })

  test("interrupting a search cancels the in-flight HTTP body", async () => {
    const started = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"output":"'))
              started.resolve()
            },
            cancel: () => aborted.resolve(),
          }),
        )
      },
    })
    try {
      const fiber = Effect.runFork(search(server.url.toString(), "slow"))
      await started.promise
      await Effect.runPromise(Fiber.interrupt(fiber))
      await aborted.promise
    } finally {
      server.stop(true)
    }
  })
})

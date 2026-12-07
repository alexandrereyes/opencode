import { describe, expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Tool as ToolRegistry } from "@opencode/core/tool"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { it, testEffect } from "../../core/test/lib/effect"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "../../core/test/lib/tool"
import type { HandoffPage, Look } from "../src/browser-handoff/card"
import { captchaInstruction, handOffContent, handOffValue } from "../src/browser-handoff/challenge"
import { browseCliRefusal, browseCliSubcommand } from "../src/browser-handoff/cli"
import {
  handoffDescription,
  makeHandoffExecute,
  makeWaits,
  sharedWaits,
  waitingRefusal,
} from "../src/browser-handoff/wait"
import { continueHandoff, makeHandoffs, patchHandoffTool, registerHandoffTool } from "../src/browser-handoff/index"
import { makeRegistry } from "../src/browser-handoff/registry"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { world } from "../../core/test/mcp/harness"
import { permissionLayer } from "../../core/test/lib/permission"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import fs from "node:fs/promises"
import path from "node:path"

const sessionID = Session.ID.make("ses_handoff_wait")

/** A tab the test scripts: each look takes the next answer, the last one for good. */
function tab(looks: Look[], open: Record<string, number> = { "3": 3, "work-mail": 7 }) {
  const cleared: number[] = []
  let seen = 0
  const page: HandoffPage = {
    resolve: async (ref) => {
      const found = open[String(ref)]
      if (found === undefined) throw new Error(`Tab ${JSON.stringify(ref)} is not open.`)
      return { tab: found, ...(typeof ref === "string" ? { id: ref } : {}) }
    },
    look: async () => looks[Math.min(seen++, looks.length - 1)] ?? "waiting",
    clear: async (id) => void cleared.push(id),
  }
  return { page, cleared, seen: () => seen }
}

const context = (id: string, cancel?: Effect.Effect<void>) => ({
  sessionID,
  id: Tool.CallID.make(id),
  ...(cancel ? { cancel } : {}),
})

/** Waits for a forked call to register its wait: resolving its tab is a promise, which no clock moves. */
const started = (waits: ReturnType<typeof makeWaits>, count = 1): Effect.Effect<void> =>
  Effect.suspend(() =>
    waits.list().length >= count
      ? Effect.void
      : Effect.andThen(
          Effect.promise(() => new Promise((resolve) => setImmediate(resolve))),
          started(waits, count),
        ),
  )

/** The call's answer as the agent reads it: its output, or its failure's text. */
const answer = (exit: Exit.Exit<Tool.Result, Tool.Error>) =>
  Exit.match(exit, {
    onSuccess: (result) => ({ output: result.output }),
    onFailure: (cause) => ({ error: cause.reasons.flatMap((reason) => ("error" in reason ? [reason.error] : [])) }),
  })

describe("the plugin's own handoff answers as browse does", () => {
  it.effect("Continue on the card, after a page that did not answer, returns continued and takes the card away", () =>
    Effect.gen(function* () {
      const waits = makeWaits()
      const fake = tab(["unreachable", "waiting", "continued"])
      const execute = makeHandoffExecute({ waits, page: fake.page, pollMs: 500 })
      const fiber = yield* execute({ message: "Entre", tab: 3 }, context("call_1")).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(fiber)).toEqual({
        output: { outcome: "continued", tab: 3 },
        content: [{ type: "text", text: '{"outcome":"continued","tab":3}' }],
      })
      expect(fake.cleared).toEqual([3])
      expect(waits.list()).toEqual([])
    }),
  )

  it.effect("its timeout, the tab closing and the call's stop fail it with browse's outcome", () =>
    Effect.gen(function* () {
      const waits = makeWaits()
      // `timeoutSeconds` is respected: nothing at 2.9 s, timeout at 3 s.
      const timed = yield* makeHandoffExecute({ waits, page: tab(["waiting"]).page })(
        { message: "Entre", tab: 3, timeoutSeconds: 3 },
        context("call_1"),
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("2900 millis")
      expect(waits.list()).toHaveLength(1)
      yield* TestClock.adjust("100 millis")
      expect(answer(yield* Fiber.join(timed))).toEqual({
        error: [new Tool.Error({ message: '{"outcome":"timeout","tab":3}' })],
      })

      // Without `timeoutSeconds` it waits browse's 600 s.
      const long = yield* makeHandoffExecute({ waits, page: tab(["waiting"]).page })(
        { message: "Entre", tab: 3 },
        context("call_2"),
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("599 seconds")
      expect(waits.list()).toHaveLength(1)
      yield* TestClock.adjust("1 second")
      expect(answer(yield* Fiber.join(long))).toEqual({
        error: [new Tool.Error({ message: '{"outcome":"timeout","tab":3}' })],
      })

      const closed = yield* makeHandoffExecute({ waits, page: tab(["waiting", "closed"]).page })(
        { message: "Entre", tab: "work-mail" },
        context("call_3"),
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("1 second")
      expect(answer(yield* Fiber.join(closed))).toEqual({
        error: [new Tool.Error({ message: '{"outcome":"closed","tab":7}' })],
      })

      const stop = yield* Deferred.make<void>()
      const fake = tab(["waiting"])
      const stopped = yield* makeHandoffExecute({ waits, page: fake.page })(
        { message: "Entre", tab: 3 },
        context("call_4", Deferred.await(stop)),
      ).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(stop, undefined)
      expect(answer(yield* Fiber.join(stopped))).toEqual({
        error: [new Tool.Error({ message: '{"outcome":"cancelled","tab":3}' })],
      })
      expect(fake.cleared).toEqual([3])
      expect(waits.list()).toEqual([])
    }),
  )

  it.effect("the apps' continue ends the waiting call it names, and another handoff on the tab cancels the first", () =>
    Effect.gen(function* () {
      const waits = makeWaits()
      const registry = makeRegistry()
      const handoffs = makeHandoffs({
        registry,
        scope: yield* Effect.scope,
        graceMs: 3_000,
        now: () => 0,
        announce: () => Effect.void,
      })
      const execute = makeHandoffExecute({ waits, page: tab(["waiting"]).page })
      // One Code Mode program (one tool part) hands off on two tabs: the hooks record each, the tool waits on each.
      const hand = (input: { readonly message: string; readonly tab: number | string }) =>
        handoffs
          .before({ tool: "browse.handoff", sessionID, messageID: "msg_1", id: "call_1", input })
          .pipe(
            Effect.andThen(execute(input, context("call_1"))),
            Effect.exit,
            Effect.forkChild({ startImmediately: true }),
          )
      const first = yield* hand({ message: "Entre", tab: 3 })
      const other = yield* hand({ message: "Outra", tab: "work-mail" })
      yield* started(waits, 2)
      // Before the grace period the apps list no handoff, so there is none to continue.
      expect(registry.waiting()).toEqual([])
      yield* TestClock.adjust("3 seconds")
      const listed = registry.waiting().find((entry) => entry.message === "Entre")
      expect(continueHandoff(registry, waits, "brw_unknown")).toBe(false)
      expect(continueHandoff(registry, waits, listed?.id ?? "")).toBe(true)
      expect(answer(yield* Fiber.join(first))).toEqual({ output: { outcome: "continued", tab: 3 } })
      expect(waits.list().map((wait) => wait.tab)).toEqual([7])
      // Its call ended but is still listed for a moment: a second Continue never ends the other handoff of the call.
      expect(continueHandoff(registry, waits, listed?.id ?? "")).toBe(false)

      const replacing = yield* execute({ message: "De novo", tab: "work-mail" }, context("call_2")).pipe(
        Effect.exit,
        Effect.forkChild({ startImmediately: true }),
      )
      expect(answer(yield* Fiber.join(other))).toEqual({
        error: [new Tool.Error({ message: '{"outcome":"cancelled","tab":7}' })],
      })
      expect(waits.list().map((wait) => wait.callID)).toEqual(["call_2"])
      yield* Fiber.interrupt(replacing)
      // An interrupted call leaves nothing behind.
      expect(waits.list()).toEqual([])
    }),
  )

  test.each([
    [{ tab: 3 }, "message is required"],
    [{ message: "x" }, "tab is required: the id navigate or tabs new returned"],
    [{ message: "x", tab: 9 }, "Tab 9 is not open."],
    [
      { message: "x", tab: 3, timeoutSeconds: 0 },
      "timeoutSeconds must be a whole number of seconds, at least 1 (it defaults to 600); got 0",
    ],
  ])("a call browse would refuse fails at once and never waits: %j", async (input, message) => {
    const waits = makeWaits()
    const fake = tab(["waiting"])
    const exit = await Effect.runPromiseExit(makeHandoffExecute({ waits, page: fake.page })(input, context("call_1")))
    expect(answer(exit)).toEqual({ error: [new Tool.Error({ message })] })
    expect(fake.seen()).toBe(0)
    expect(waits.list()).toEqual([])
  })
})

it.effect("while a handoff waits, agents may read its tab but not act on it; other tabs are theirs", () =>
  Effect.gen(function* () {
    const waits = makeWaits()
    const fiber = yield* makeHandoffExecute({ waits, page: tab(["waiting"]).page })(
      { message: "Entre", tab: "work-mail" },
      context("call_1"),
    ).pipe(Effect.forkChild({ startImmediately: true }))
    yield* started(waits)
    const refused = (tool: string, input: unknown) => waitingRefusal(waits, tool, input) !== undefined
    expect(waitingRefusal(waits, "browse_click", { tab: 7, x: 1, y: 1 })).toStartWith(
      "browse blocked click: a handoff is waiting on the user in this tab",
    )
    expect(
      [
        ["browse.type", { tab: "work-mail", text: "x" }],
        ["browse_eval", { tab: 7, expression: "1" }],
        ["browse_navigate", { tab: 7, url: "https://example.com" }],
        ["browse_tabs", { action: "close", tabs: [3, 7] }],
        ["browse_tabs", { action: "new", id: "work-mail" }],
        ["browse_demonstrate", { tab: 7, message: "x" }],
      ].map(([tool, input]) => refused(String(tool), input)),
    ).toEqual([true, true, true, true, true, true])
    expect(
      [
        ["browse_screenshot", { tab: 7 }],
        ["browse_snapshot", { tab: "work-mail" }],
        ["browse_tabs", {}],
        ["browse_click", { tab: 3, x: 1, y: 1 }],
        ["browse_navigate", { url: "https://example.com" }],
        ["browse_handoff", { tab: 7, message: "De novo" }],
        ["shell", { command: "browse click --tab 7" }],
      ].map(([tool, input]) => refused(String(tool), input)),
    ).toEqual([false, false, false, false, false, false, false])
    yield* Fiber.interrupt(fiber)
    expect(refused("browse_click", { tab: 7, x: 1, y: 1 })).toBe(false)
  }),
)

test("browse 0.3.0's advice to try a captcha first becomes a handoff at once, wherever the warning travels", () => {
  // The warning as browse 0.3.0 writes it (`browse-page` `challenge::warning`).
  const warning =
    "Blocked by a cloudflare interactive challenge on https://loja.example (element #turnstile). Try solving it first; if it doesn't clear, don't retry-loop or reload — call handoff(\"Solve the security check on https://loja.example, then click Continue\") so the user does it, or stop."
  const fixed =
    'Blocked by a cloudflare interactive challenge on https://loja.example (element #turnstile). Don\'t retry, reload or try to solve it: call handoff("Solve the security check on https://loja.example, then click Continue") so the user does it, or stop.'
  const output = { url: "https://loja.example/", tab: 3, challenge: { kind: "interactive" }, warning }
  expect(handOffValue(output)).toEqual({ ...output, warning: fixed })
  expect(
    handOffContent([
      { type: "text", text: JSON.stringify(output, null, 2) },
      { type: "text", text: `Warning: ${warning}` },
      { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
    ]),
  ).toEqual([
    { type: "text", text: JSON.stringify({ ...output, warning: fixed }, null, 2) },
    { type: "text", text: `Warning: ${fixed}` },
    { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" },
  ])
  // Results without it are passed on untouched (the hook then leaves the result alone).
  const plain = { url: "https://loja.example/", warning: "Blocked: https://loja.example refused the visit." }
  expect(handOffValue(plain)).toBe(plain)
  const content = [{ type: "text" as const, text: "ok" }]
  expect(handOffContent(content)).toBe(content)
})

// The real tool registry and hooks: the plugin's tool hooks are registered first, browse's MCP tools arrive later.
const fake = tab(["continued"])
const relay: string[] = []
const relayInputs: unknown[] = []
const shellRuns: string[] = []
const pluginNode = LayerNode.make({
  name: "test/browser-handoff-tool",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(
        { id: "custom", effect: (ctx) => registerHandoffTool(ctx, fake.page) },
        { session: { hook: (name, callback) => hooks.register("session", name, callback) } },
        (name, callback) => hooks.register("tool", name, callback),
      )
    }),
  ),
  deps: [ToolRegistry.node, PluginHooks.node],
})
const registry = testEffect(
  AppNodeBuilder.build(LayerNode.group([ToolRegistry.node, PluginHooks.node, pluginNode]), toolNodeReplacements()),
)

const shellTool = Effect.gen(function* () {
  const tools = yield* ToolRegistry.Service
  yield* tools.transform((editor) => {
    editor.add({
      name: "shell",
      options: { codemode: false },
      description: "shell",
      input: { type: "object" as const, properties: { command: { type: "string" as const } } },
      output: {},
      execute: (input) =>
        Effect.sync(() => {
          const command =
            typeof input === "object" && input !== null && "command" in input ? String(input.command) : ""
          shellRuns.push(command)
          return { output: { command } }
        }),
    })
  })
  return tools
})

/** browse's tools as its MCP server registers them, each recording that the relay was reached. */
const browseTools = Effect.gen(function* () {
  const tools = yield* ToolRegistry.Service
  const reach = (name: string, output: unknown) => ({
    name,
    options: { namespace: "browse", codemode: true },
    description: `browse's own ${name}`,
    input: { type: "object" as const, properties: {} },
    output: {},
    execute: (input: unknown) => Effect.sync(() => (relay.push(name), relayInputs.push(input), { output })),
  })
  yield* tools.transform((editor) => {
    editor.add(reach("handoff", { outcome: "continued", tab: 0 }))
    editor.add(reach("click", { clicked: "e2" }))
    editor.add(
      reach("navigate", {
        tab: 3,
        warning:
          "Blocked by a cloudflare interactive challenge on https://loja.example (element #turnstile). Try solving it first; if it doesn't clear, don't retry-loop or reload — call handoff(\"Solve the security check on https://loja.example, then click Continue\") so the user does it, or stop.",
      }),
    )
  })
  return tools
})

const call = (id: string, name: string, input: unknown) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name, input },
})

registry.live(
  "a request that offers browse's tools, directly or in Code Mode, carries the captcha rule; others do not",
  () =>
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const texts = (tools: Record<string, { description: string; input: {} }>) =>
        hooks
          .trigger("session", "context", {
            sessionID,
            agent: toolIdentity.agent,
            model: { providerID: Provider.ID.make("test"), id: Model.ID.make("test") },
            system: [],
            messages: [],
            options: {},
            tools,
          })
          .pipe(Effect.map((event) => event.system.map((part) => part.text)))
      const tool = { description: "", input: {} }
      // Code Mode without browse's tools registered, and direct tools that are not browse's.
      expect(yield* texts({ execute: tool, shell: tool })).toEqual([])
      expect(yield* texts({ browse_click: tool })).toEqual([captchaInstruction])
      yield* browseTools
      expect(yield* texts({ execute: tool })).toEqual([captchaInstruction])
      expect(yield* texts({ shell: tool, browser_open: tool })).toEqual([])
    }),
)

registry.live("browse's handoff runs in the plugin, never on the relay, as a direct call and inside Code Mode", () =>
  Effect.gen(function* () {
    relay.length = 0
    const tools = yield* browseTools
    // The first browse call finds the tools registered after the plugin's patch and patches them again.
    const navigated = yield* executeTool(tools, call("call_1", "browse_navigate", { url: "https://loja.example" }))
    expect(navigated.output.warning).toContain("Don't retry, reload or try to solve it: call handoff(")
    expect((yield* tools.list()).find((tool) => tool.id === "browse_handoff")?.description).toBe(handoffDescription)
    const direct = yield* executeTool(tools, call("call_2", "browse_handoff", { message: "Entre", tab: 3 }))
    expect(direct).toMatchObject({ status: "completed", output: { outcome: "continued", tab: 3 } })
    const program = yield* executeTool(
      tools,
      call("call_3", "execute", { code: 'return await tools.browse.handoff({ message: "Entre", tab: "work-mail" })' }),
    )
    expect(JSON.stringify(program)).toContain('\\"outcome\\":\\"continued\\",\\"tab\\":7')
    expect(relay).toEqual(["navigate"])
    // While a handoff waits on a tab, a call that would act on it is refused before it reaches the relay.
    const waits = sharedWaits()
    waits.add({ id: "wait_1", sessionID, callID: "call_9", tab: 3, message: "x", ref: 3, settle: () => true })
    yield* Effect.addFinalizer(() => Effect.sync(() => waits.remove("wait_1")))
    const blocked = yield* executeTool(
      tools,
      call("call_4", "browse_navigate", { tab: 3, url: "https://loja.example" }),
    )
    expect(blocked.error?.message).toStartWith("browse blocked navigate: a handoff is waiting on the user in this tab")
    // Numeric-string tab arguments are coerced before both the wait check and the relay call.
    const blockedStringTab = yield* executeTool(
      tools,
      call("call_5", "browse_click", { tab: "3", ref: "e2" }),
    )
    expect(blockedStringTab.error?.message).toStartWith(
      "browse blocked click: a handoff is waiting on the user in this tab",
    )
    waits.remove("wait_1")
    relayInputs.length = 0
    const clicked = yield* executeTool(tools, call("call_6", "browse_click", { tab: "701215742", ref: "e2" }))
    expect(clicked).toMatchObject({ status: "completed", output: { clicked: "e2" } })
    expect(relayInputs).toEqual([{ tab: 701215742, ref: "e2" }])
    expect(relay).toEqual(["navigate", "click"])
  }),
)

test("browseCliSubcommand flags browser-driving CLI calls and allows admin commands, help and mentions", () => {
  expect(
    browseCliSubcommand(
      `browse handoff --json '{"tab": 701215739, "timeoutSeconds": 300, "message": "Faça login"}'`,
    ),
  ).toBe("handoff")
  expect(browseCliSubcommand("/opt/homebrew/bin/browse navigate https://appstoreconnect.apple.com/apps")).toBe(
    "navigate",
  )
  expect(browseCliSubcommand("browse click e2 --tab 701215742 && sleep 2 && browse snapshot --tab 701215742")).toBe(
    "click",
  )
  expect(browseCliSubcommand("browse snapshot --tab 3 && browse handoff --tab 3 --message 'Entre'")).toBe("handoff")
  expect(browseCliSubcommand("FOO=1 timeout -k 5 310 browse demonstrate --tab 3")).toBe("demonstrate")
  expect(browseCliSubcommand("sh -c 'browse eval \"document.title\" --tab 7'")).toBe("eval")
  expect(browseCliSubcommand("mac -C /repo browse click e1 --tab 3")).toBe("click")
  expect(browseCliSubcommand("echo $(browse snapshot --tab 3)")).toBe("snapshot")
  expect(browseCliSubcommand("bash <<EOF\nbrowse navigate https://example.com\nEOF")).toBe("navigate")

  for (const allowed of [
    "browse --help",
    "browse --version",
    "browse version",
    "browse status",
    "browse status --json",
    "browse update",
    "browse update --check",
    "browse restart",
    "browse install",
    "browse tools",
    "browse pair --revoke navigate",
    "browse handoff --help",
    "browse navigate -h",
    "which browse && browse --help | head -n 40",
    "ls -la /opt/homebrew/bin/browse",
    `rg "browse handoff" packages/`,
    `git commit -m "fix browse handoff"`,
    "ssh host browse navigate https://example.com",
    "docker exec app browse click e1 --tab 3",
    "cat <<EOF > note.txt\nbrowse handoff --tab 3\nEOF",
  ])
    expect(browseCliSubcommand(allowed)).toBeUndefined()

  expect(browseCliRefusal("handoff")).toContain("browse_handoff")
  expect(browseCliRefusal("handoff")).toContain("notifications")
  expect(browseCliRefusal("navigate")).toContain("browse_navigate")
})

registry.live("shell refuses browser-driving browse CLI calls only when browse MCP tools are registered", () =>
  Effect.gen(function* () {
    shellRuns.length = 0
    const tools = yield* shellTool
    // Without browse MCP tools registered, the CLI is not refused.
    const beforeMcp = yield* executeTool(
      tools,
      call("call_sh_1", "shell", { command: "browse navigate https://example.com" }),
    )
    expect(beforeMcp.status).toBe("completed")
    expect(shellRuns).toEqual(["browse navigate https://example.com"])

    yield* browseTools
    const blockedHandoff = yield* executeTool(
      tools,
      call("call_sh_2", "shell", {
        command: `browse handoff --json '{"tab": 701215739, "message": "Login"}'`,
      }),
    )
    expect(blockedHandoff.status).toBe("error")
    expect(blockedHandoff.error?.message).toContain("browse_handoff")

    const blockedNav = yield* executeTool(
      tools,
      call("call_sh_3", "shell", { command: "browse navigate https://appstoreconnect.apple.com" }),
    )
    expect(blockedNav.status).toBe("error")
    expect(blockedNav.error?.message).toContain("browse_navigate")

    // Setup and diagnostic commands keep working even while browse MCP tools are registered.
    const allowedStatus = yield* executeTool(tools, call("call_sh_4", "shell", { command: "browse status --json" }))
    expect(allowedStatus.status).toBe("completed")
    expect(shellRuns).toEqual(["browse navigate https://example.com", "browse status --json"])
  }),
)

// OpenCode's real MCP registration of a `browse` server (the stand-in of `test/fixture/browse-mcp.ts`, a real MCP
// server over stdio): the tool the plugin patches is the one OpenCode names, and its call never reaches the server.
testEffect(Layer.empty).live(
  "the patch reaches the handoff tool OpenCode registers for the browse MCP server",
  () =>
    Effect.gen(function* () {
      const log = path.join((yield* tmpdirScoped()).path, "calls.jsonl")
      const places = yield* world
      const place = yield* places.open({
        servers: {
          browse: new ConfigMCP.Local({
            type: "local",
            command: [process.execPath, path.join(import.meta.dir, "fixture/browse-mcp.ts")],
            environment: { BROWSE_FAKE_CALLS_LOG: log },
          }),
        },
        permission: permissionLayer({ assert: () => Effect.void }),
      })
      yield* place.settled("browse")
      yield* place.mcpTool.flush
      const waits = makeWaits()
      const ensure = yield* patchHandoffTool(
        place.tools,
        makeHandoffExecute({ waits, page: tab(["waiting", "continued"]).page, pollMs: 1 }),
      )
      yield* ensure
      expect((yield* place.tools.list()).find((tool) => tool.id === "browse_handoff")?.description).toBe(
        handoffDescription,
      )
      yield* executeTool(place.tools, call("call_1", "browse_navigate", { url: "https://example.com" }))
      const handed = yield* executeTool(
        place.tools,
        call("call_2", "browse_handoff", { message: "Entre", tab: 3, timeoutSeconds: 30 }),
      )
      expect(handed).toMatchObject({ status: "completed", output: { outcome: "continued", tab: 3 } })
      const reached = (yield* Effect.promise(() => fs.readFile(log, "utf8")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).name)
      expect(reached).toEqual(["navigate"])
    }),
  // One cold bun child that loads the MCP SDK.
  { timeout: 30_000 },
)

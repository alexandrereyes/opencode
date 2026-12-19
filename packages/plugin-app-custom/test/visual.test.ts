import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect, Exit, Option, Schema } from "effect"
import { noToolCalls } from "../../core/test/lib/tool"
import {
  executeVisualRender,
  Input,
  Output,
  registerVisual,
  renderMessage,
  toolName,
} from "../src/visual"
import { prepareVisual } from "../src/visual/prepare"
import { Visual } from "../src/visual/rpc"
import { isValidVisualID, makeVisualStore } from "../src/visual/store"

const tempDirs: string[] = []

async function makeTempDir(prefix = "visual-test-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// Minimal valid image headers/payloads by format.
const pngBytes = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const gifBytes = new TextEncoder().encode("GIF89a\x01\x00\x01\x00\x80\x00\x00")
const webpBytes = new TextEncoder().encode("RIFF\x10\x00\x00\x00WEBPVP8 ")
const svgBytes = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')

async function runPrepare(input: Parameters<typeof prepareVisual>[0]) {
  return Effect.runPromiseExit(prepareVisual(input))
}

function errorMessage(exit: Exit.Exit<unknown, Tool.Error>) {
  if (Exit.isSuccess(exit)) return undefined
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  return error && error._tag === "Fail" ? error.error.message : undefined
}

test.each([
  { label: "vh in <style>", html: "<style>.box { height: 100vh; }</style><div>ok</div>", allowed: false },
  { label: "dvh decimal in <style>", html: "<style>.box { min-height: 50.5dvh; }</style><div>ok</div>", allowed: false },
  { label: "svh in calc()", html: "<style>.box { height: calc(100svh - 16px); }</style><div>ok</div>", allowed: false },
  { label: "lvh in <style>", html: "<style>.box { max-height: 80lvh; }</style><div>ok</div>", allowed: false },
  { label: "vb in <style>", html: "<style>.box { block-size: 60vb; }</style><div>ok</div>", allowed: false },
  { label: "vh in inline style attribute", html: '<div style="min-height: 75vh">ok</div>', allowed: false },
  { label: "vh in <script> string", html: '<script>el.style.height = "100vh";</script><div>ok</div>', allowed: false },
  { label: "dvh in <script> template literal", html: '<script>const css = `height: ${h}dvh`;</script><div>ok</div>', allowed: false },
  { label: "CSS comment with vh in <style>", html: "<style>/* height: 100vh; */ .box { height: 240px; }</style><div>ok</div>", allowed: true },
  { label: "CSS comment with vh in style attr", html: '<div style="/* 50vh */ height: 200px">ok</div>', allowed: true },
  { label: "JS comments with vh in <script>", html: "<script>// 100vh\n/* 80dvh */\nconst h = '240px';</script><div>ok</div>", allowed: true },
  { label: "custom property containing 100vh", html: "<style>.box { height: var(--chart-100vh, 240px); }</style><div>ok</div>", allowed: true },
])("viewport height validation: $label", async ({ html, allowed }) => {
  const exit = await runPrepare({ title: "Chart", html, height: 300 })
  if (allowed) {
    expect(Exit.isSuccess(exit)).toBe(true)
    return
  }
  expect(Exit.isFailure(exit)).toBe(true)
  expect(errorMessage(exit)).toContain("Viewport height unit")
})

test("rejects missing/ambiguous html & path and rejects non-HTML files via path", async () => {
  const dir = await makeTempDir()
  const envFile = path.join(dir, ".env")
  const fakeHtmlFile = path.join(dir, "secret.html")
  const validHtmlFile = path.join(dir, "chart.html")
  await fs.writeFile(envFile, "API_KEY=secret\n")
  await fs.writeFile(fakeHtmlFile, "API_KEY=secret\n")
  await fs.writeFile(validHtmlFile, "  <!DOCTYPE html><html><body><p>ok</p></body></html>")

  const cases: Array<{ label: string; input: Parameters<typeof prepareVisual>[0]; expectedError?: string }> = [
    { label: "neither html nor path", input: { title: "T", height: 200 }, expectedError: "Provide either 'html' or 'path'" },
    {
      label: "both html and path",
      input: { title: "T", html: "<div>x</div>", path: validHtmlFile, height: 200 },
      expectedError: "Provide either 'html' or 'path'",
    },
    { label: "relative path", input: { title: "T", path: "chart.html", height: 200 }, expectedError: "absolute path" },
    { label: "non-.html extension", input: { title: "T", path: envFile, height: 200 }, expectedError: ".html or .htm" },
    {
      label: ".html file without html document header",
      input: { title: "T", path: fakeHtmlFile, height: 200 },
      expectedError: "<!doctype html> or <html>",
    },
    { label: "valid .html file", input: { title: "T", path: validHtmlFile, height: 200 } },
  ]

  for (const item of cases) {
    const exit = await runPrepare(item.input)
    if (!item.expectedError) {
      expect(Exit.isSuccess(exit)).toBe(true)
      continue
    }
    expect(Exit.isFailure(exit)).toBe(true)
    expect(errorMessage(exit)).toContain(item.expectedError)
  }
})

test("injects bootstrap into real <head> without corrupting <script>, <template>, <textarea>, comments or duplicating <meta>", async () => {
  const scriptLiteral = 'const tpl = "<head><meta charset=\\"utf-8\\"><img src=\\"/not-real.png\\"></head>";'
  const templateBody = '<head><meta name="viewport" content="width=100"><img src="/inert.png"></head>'
  const textareaBody = '<head></head><img src="/etc/passwd">'
  const inputHtml = [
    "<!doctype html>",
    "<!-- <head>fake comment head</head> -->",
    "<html>",
    `<script>${scriptLiteral}</script>`,
    `<template>${templateBody}</template>`,
    `<textarea>${textareaBody}</textarea>`,
    "<head>",
    '  <meta charset="UTF-8">',
    "  <title><head>Real</head></title>",
    "</head>",
    "<body><main>Hello</main></body>",
    "</html>",
  ].join("\n")

  const prepared = await Effect.runPromise(prepareVisual({ title: "Safe Head", html: inputHtml, height: 280 }))

  // Script, template, textarea and comment blocks remain untouched.
  expect(prepared.html).toContain(`<script>${scriptLiteral}</script>`)
  expect(prepared.html).toContain(`<template>${templateBody}</template>`)
  expect(prepared.html).toContain(`<textarea>${textareaBody}</textarea>`)
  expect(prepared.html).toContain("<!-- <head>fake comment head</head> -->")

  // Bootstrap tags are placed inside the real <head> (after <textarea>), without duplicating charset.
  const headPos = prepared.html.indexOf('<head>\n<meta name="viewport"')
  expect(headPos).toBeGreaterThan(prepared.html.indexOf("</textarea>"))
  const realHead = prepared.html.slice(headPos, prepared.html.indexOf("</head>", headPos))
  expect(realHead.match(/<meta\s+charset=/gi)?.length).toBe(1)
  expect(realHead.match(/<meta\s+name="viewport"/gi)?.length).toBe(1)
  expect(realHead).toContain('<style id="myagents-theme">')
  expect(realHead).toContain('<style id="myagents-base">')
  expect(realHead).toContain("display: flow-root;")
  expect(realHead).toContain("img, canvas, svg {\n  max-width: 100%;\n}")
  expect(realHead).toContain('<script id="myagents-bootstrap">')
  expect(realHead).toContain("window.__myAgentsApplyTheme")
  expect(realHead).toContain("window.__myAgentsInitialTheme")
  expect(realHead).toContain("myagents:themechange")
  // Must measure body instead of documentElement.scrollHeight so WKWebView can shrink.
  expect(prepared.html).not.toContain("documentElement.scrollHeight")

  // HTML fragment without <html>/<head> is wrapped cleanly with both meta tags.
  const fragment = await Effect.runPromise(prepareVisual({ title: "Frag", html: "<div>KPI</div>", height: 120 }))
  expect(fragment.html).toContain("<!doctype html>")
  expect(fragment.html).toContain('<meta charset="utf-8">')
  expect(fragment.html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
  expect(fragment.html).toContain("<div>KPI</div>")
})

test("inlines valid local images (absolute & file://) and fails with Tool.Error on missing or invalid images", async () => {
  const dir = await makeTempDir()
  const pngPath = path.join(dir, "chart.png")
  const jpegPath = path.join(dir, "photo.jpg")
  const gifPath = path.join(dir, "anim.gif")
  const webpPath = path.join(dir, "shot.webp")
  const svgPath = path.join(dir, "icon.svg")
  const bogusPath = path.join(dir, "fake.png")
  const missingPath = path.join(dir, "missing.png")

  await Promise.all([
    fs.writeFile(pngPath, pngBytes),
    fs.writeFile(jpegPath, jpegBytes),
    fs.writeFile(gifPath, gifBytes),
    fs.writeFile(webpPath, webpBytes),
    fs.writeFile(svgPath, svgBytes),
    fs.writeFile(bogusPath, "not actually a png"),
  ])

  const html = [
    `<img src="${pngPath}" alt="png">`,
    `<img src="${jpegPath}">`,
    `<img src="${gifPath}">`,
    `<img src="${webpPath}">`,
    `<img src="${pathToFileURL(svgPath).href}">`,
    `<img src="https://example.com/remote.png">`,
    `<img src="data:image/png;base64,AAAA">`,
    `<img src="./relative.png">`,
    `<script>const s = '<img src="${missingPath}">';</script>`,
    `<template><img src="${missingPath}"></template>`,
    `<textarea><img src="${missingPath}"></textarea>`,
  ].join("\n")

  const prepared = await Effect.runPromise(prepareVisual({ title: "Gallery", html, height: 400 }))
  expect(prepared.html).toContain(`src="data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}"`)
  expect(prepared.html).toContain(`src="data:image/jpeg;base64,${Buffer.from(jpegBytes).toString("base64")}"`)
  expect(prepared.html).toContain(`src="data:image/gif;base64,${Buffer.from(gifBytes).toString("base64")}"`)
  expect(prepared.html).toContain(`src="data:image/webp;base64,${Buffer.from(webpBytes).toString("base64")}"`)
  expect(prepared.html).toContain(`src="data:image/svg+xml;base64,${Buffer.from(svgBytes).toString("base64")}"`)
  expect(prepared.html).toContain('src="https://example.com/remote.png"')
  expect(prepared.html).toContain('src="data:image/png;base64,AAAA"')
  expect(prepared.html).toContain('src="./relative.png"')
  expect(prepared.html).toContain(`<script>const s = '<img src="${missingPath}">';</script>`)
  expect(prepared.html).toContain(`<template><img src="${missingPath}"></template>`)
  expect(prepared.html).toContain(`<textarea><img src="${missingPath}"></textarea>`)

  const badExit = await runPrepare({
    title: "Broken",
    html: `<img src="${missingPath}"><img src="${bogusPath}">`,
    height: 200,
  })
  expect(Exit.isFailure(badExit)).toBe(true)
  const msg = errorMessage(badExit) ?? ""
  expect(msg).toContain(missingPath)
  expect(msg).toContain(bogusPath)
})

test("visual_render persists and custom.visual.get serves valid IDs while rejecting missing and traversal IDs", async () => {
  const parent = await makeTempDir()
  const root = path.join(parent, "visuals")
  await fs.writeFile(
    path.join(parent, "escape.json"),
    JSON.stringify({ id: "../escape", title: "Secret", height: 100, html: "<b>nope</b>", createdAt: 1 }),
  )

  let clock = 1_700_000_000_000
  const store = makeVisualStore({ root, maxAgeMs: 10_000, maxFiles: 2, now: () => clock })

  const registeredTools: Array<Tool.Info & { readonly id: string }> = []
  let rpcGet:
    | ((
        input: Visual.GetInput,
        ctx: {
          error: (
            type: "not_found",
            message: string,
            data: Visual.NotFound,
          ) => { readonly type: "not_found"; readonly message: string; readonly data: Visual.NotFound }
        },
      ) => Effect.Effect<
        Visual.Document,
        { readonly type: "not_found"; readonly message: string; readonly data: Visual.NotFound }
      >)
    | undefined

  const editor: ToolEditor = {
    list: () => registeredTools,
    get: (name) => registeredTools.find((item) => item.name === name),
    add: (tool) => {
      registeredTools.push({ ...tool, id: tool.name })
    },
    update: () => {},
    remove: () => {},
    namespace: () => {},
  }

  const rpcCtx = {
    register: (def: typeof Visual.Definition, handlers: { get: NonNullable<typeof rpcGet> }) => {
      expect(def.id).toBe("custom.visual")
      rpcGet = handlers.get
      return Effect.succeed({ events: { emit: () => Effect.void } })
    },
  }

  const toolCtx = {
    transform: (fn: (ed: ToolEditor) => void) => Effect.sync(() => fn(editor)),
  }

  await Effect.runPromise(
    Effect.scoped(registerVisual({ rpc: rpcCtx, tool: toolCtx } as unknown as Parameters<typeof registerVisual>[0], store)),
  )

  const tool = registeredTools.find((item) => item.name === toolName)
  expect(tool).toBeDefined()
  expect(tool?.options).toEqual({ codemode: false })

  const toolContext: Tool.Context = {
    sessionID: Session.ID.make("ses_vis"),
    agent: Agent.ID.make("build"),
    messageID: SessionMessage.ID.make("msg_vis"),
    id: Tool.CallID.make("call_vis"),
    progress: () => Effect.void,
    tool: noToolCalls,
  }

  const input = { title: "Latency Distribution", html: "<section>95th: 42ms</section>", height: 340 }
  expect(Option.getOrUndefined(Schema.decodeUnknownOption(Input)(input))).toEqual(input)

  const result = await Effect.runPromise(tool!.execute(input, toolContext))
  expect(Option.getOrUndefined(Schema.decodeUnknownOption(Output)(result.output))).toEqual(result.output)
  const visualID = result.output.visualID
  expect(isValidVisualID(visualID)).toBe(true)
  expect(result).toEqual({
    output: {
      visualID,
      title: "Latency Distribution",
      height: 340,
      message: renderMessage,
    },
    content: renderMessage,
    metadata: {
      visual: {
        id: visualID,
        title: "Latency Distribution",
        height: 340,
      },
    },
  })

  const makeError = (type: "not_found", message: string, data: Visual.NotFound) => ({ type, message, data })
  const fetched = await Effect.runPromise(rpcGet!({ id: visualID }, { error: makeError }))
  expect(await Visual.Definition.methods.get.output["~standard"].validate(fetched)).toEqual({ value: fetched })
  expect(fetched.id).toBe(visualID)
  expect(fetched.title).toBe("Latency Distribution")
  expect(fetched.height).toBe(340)
  expect(fetched.createdAt).toBe(clock)
  expect(fetched.html).toContain("<section>95th: 42ms</section>")
  expect(fetched.html).toContain('<script id="myagents-bootstrap">')

  for (const badID of ["vis_missing", "../escape", "vis_../escape", "vis_a/b", "notvis_123", ""]) {
    const exit = await Effect.runPromiseExit(rpcGet!({ id: badID }, { error: makeError }))
    expect(Exit.isFailure(exit)).toBe(true)
    const fail = Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail") : undefined
    expect(fail && fail._tag === "Fail" ? fail.error : undefined).toMatchObject({
      type: "not_found",
      data: { id: badID },
    })
  }

  // Retention: prune removes stale temp files, expired documents, and oldest files beyond maxFiles.
  clock += 1_000
  const second = await Effect.runPromise(executeVisualRender({ title: "Two", html: "<p>2</p>", height: 120 }, store))
  clock += 1_000
  const third = await Effect.runPromise(executeVisualRender({ title: "Three", html: "<p>3</p>", height: 120 }, store))

  const oldestFile = path.join(root, `${visualID}.json`)
  const secondFile = path.join(root, `${second.output.visualID}.json`)
  const thirdFile = path.join(root, `${third.output.visualID}.json`)
  const staleTmp = path.join(root, ".orphan.tmp")
  await fs.writeFile(staleTmp, "partial")

  await fs.utimes(oldestFile, new Date(clock - 5_000), new Date(clock - 5_000))
  await fs.utimes(secondFile, new Date(clock - 2_000), new Date(clock - 2_000))
  await fs.utimes(thirdFile, new Date(clock - 1_000), new Date(clock - 1_000))
  await fs.utimes(staleTmp, new Date(clock - 2 * 60 * 60 * 1000), new Date(clock - 2 * 60 * 60 * 1000))

  await Effect.runPromise(store.prune())
  expect(await Effect.runPromise(store.get(visualID))).toBeUndefined()
  expect(await Effect.runPromise(store.get(second.output.visualID))).toBeDefined()
  expect(await Effect.runPromise(store.get(third.output.visualID))).toBeDefined()
  expect(await Bun.file(staleTmp).exists()).toBe(false)
})

test("Input schema enforces title, height and inline html constraints", () => {
  const decode = Schema.decodeUnknownOption(Input)
  expect(Option.isNone(decode({ title: "   ", html: "<p>x</p>", height: 200 }))).toBe(true)
  expect(Option.isNone(decode({ title: "x", html: "<p>x</p>", height: 79 }))).toBe(true)
  expect(Option.isNone(decode({ title: "x", html: "<p>x</p>", height: 2001 }))).toBe(true)
  expect(Option.isNone(decode({ title: "x", html: "<p>x</p>", height: 200.5 }))).toBe(true)
})

test.each([
  { label: "no canvas and no theme listener -> applied", hasCanvas: false, registerListener: false, expected: "applied" },
  { label: "canvas without theme listener -> reload", hasCanvas: true, registerListener: false, expected: "reload" },
  { label: "canvas with myagents:themechange listener -> applied", hasCanvas: true, registerListener: true, expected: "applied" },
])("bootstrap __myAgentsApplyTheme live theme update: $label", async ({ hasCanvas, registerListener, expected }) => {
  const prepared = await Effect.runPromise(prepareVisual({ title: "Theme", html: "<div>ok</div>", height: 200 }))
  const match = /<script id="myagents-bootstrap">\n([\s\S]*?)\n<\/script>/.exec(prepared.html)
  expect(match?.[1]).toBeDefined()

  type ListenerCall = { readonly type: string; readonly listener: (event: unknown) => void; readonly options: unknown }
  const registered: ListenerCall[] = []
  const dispatched: Array<{ readonly type: string; readonly detail: unknown }> = []
  const themeStyle = { id: "myagents-theme", textContent: "" }

  const win: Record<string, unknown> = {
    __myAgentsInitialTheme: { appearance: "light", variables: { "--foreground": "#111111" } },
    addEventListener(type: string, listener: (event: unknown) => void, options?: unknown) {
      registered.push({ type, listener, options })
    },
    dispatchEvent(event: { readonly type: string; readonly detail: unknown }) {
      dispatched.push(event)
      for (const entry of registered) {
        if (entry.type === event.type) entry.listener(event)
      }
      return true
    },
  }

  const doc = {
    readyState: "loading",
    body: null,
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {} },
    getElementById: (id: string) => (id === "myagents-theme" ? themeStyle : null),
    createElement: () => themeStyle,
    addEventListener: () => {},
    querySelector: (selector: string) => (selector === "canvas" && hasCanvas ? {} : null),
  }

  class FakeCustomEvent {
    readonly type: string
    readonly detail: unknown
    constructor(type: string, init?: { readonly detail?: unknown }) {
      this.type = type
      this.detail = init?.detail
    }
  }

  const runBootstrap = new Function("window", "document", "CustomEvent", "Element", match![1]!)
  runBootstrap(win, doc, FakeCustomEvent, class {})

  // Synchronous initial theme applied during bootstrap without firing a live themechange event.
  expect(themeStyle.textContent).toBe(":root{color-scheme:light;--foreground:#111111;}")
  expect(dispatched).toHaveLength(0)

  const received: unknown[] = []
  const addListener = win.addEventListener as (type: string, listener: (event: unknown) => void, options?: unknown) => void
  const listenerOptions = { passive: true }
  if (registerListener) {
    addListener("myagents:themechange", (event) => received.push(event), listenerOptions)
  }

  const applyTheme = win.__myAgentsApplyTheme as (theme: {
    appearance: "dark" | "light"
    variables: Record<string, string>
  }) => string
  const nextTheme = { appearance: "dark" as const, variables: { "--foreground": "#eeeeee", "--accent": "#4c8dff" } }
  const outcome = applyTheme(nextTheme)

  expect(outcome).toBe(expected)
  expect(themeStyle.textContent).toBe(":root{color-scheme:dark;--foreground:#eeeeee;--accent:#4c8dff;}")
  expect(dispatched).toHaveLength(1)
  expect(dispatched[0]).toEqual({ type: "myagents:themechange", detail: nextTheme })
  if (registerListener) {
    expect(received).toHaveLength(1)
    expect(registered.find((entry) => entry.type === "myagents:themechange")?.options).toBe(listenerOptions)
  }
})

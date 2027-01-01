#!/usr/bin/env bun
/**
 * The passkey companion end to end (`docs/browse-handoff-remoto.md`, Passkeys), isolated as `browse-lab.ts` says: the
 * real extension in a Chromium of its own, the real broker with its `/companion`, the real browse, and a viewer. Checks
 * that the controlled tab's request reaches the viewer and both answers, and above all that nobody else's does: without
 * control, in another tab, while someone uses that Chrome, after giving back, and once the server is gone.
 *
 *   bun script/browse-passkey-check.ts --browse <browse binary> --extension <unpacked browse extension, same version> \
 *     --chrome <Chromium or Chrome for Testing executable> [--port 19995] [--hub 19777] [--devtools 19996]
 */
import { Schema } from "effect"
import { parseArgs } from "node:util"
import { callTool, jsonOf, relayEndpoint } from "../src/resources/adapters/browse-relay.js"
import { makeBrowseAdapter, type ChromeState } from "../src/resources/adapters/chrome-browse.js"
import { createBroker } from "../src/resources/broker.js"
import { companionID, makeCompanion } from "../src/resources/companion.js"
import type { ResourceProtocol } from "../src/resources/protocol.js"
import { alive, startLab, until } from "./browse-lab.js"

const { values: flags } = parseArgs({
  options: {
    browse: { type: "string" },
    extension: { type: "string" },
    chrome: { type: "string" },
    port: { type: "string", default: "19995" },
    hub: { type: "string", default: "19777" },
    devtools: { type: "string", default: "19996" },
  },
})
if (!flags.browse || !flags.extension || !flags.chrome) throw new Error("--browse, --extension and --chrome are needed")
const hub = Number(flags.hub)

const serve = async () => {
  const companion = makeCompanion()
  const broker = createBroker({ browse: makeBrowseAdapter(companion), companion, machine: async () => undefined })
  await broker.start({ port: hub })
  if (broker.port() !== hub) throw new Error(`Port ${hub} is taken`)
  return broker
}
const broker = await serve()
const lab = await startLab({
  browse: flags.browse,
  extension: flags.extension,
  chrome: flags.chrome,
  port: Number(flags.port),
  companion: hub,
  devtools: Number(flags.devtools),
})
// `ask()` asks for a passkey; `asked` has how each request went, "pending" while Chrome or the viewer holds it.
const page = `<title>Entrar</title><button id=b style="width:300px;height:80px">Entrar com passkey</button><script>
window.asked=[];window.ask=async()=>{const i=asked.push("pending")-1;stop=new AbortController();try{await navigator.credentials.get({signal:stop.signal,publicKey:{challenge:new Uint8Array(16),rpId:location.hostname}});asked[i]="ok"}catch(e){asked[i]=e.name}};var stop;b.onclick=ask</script>`
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response(page + alive, { headers: { "content-type": "text/html" } }),
})
const failures: string[] = []
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures.push(name)
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`)
}
/** Runs in the extension's own worker, through DevTools. */
const worker = async (expression: string) => {
  const targets = (await fetch(`http://127.0.0.1:${flags.devtools}/json`).then((response) => response.json())) as {
    url: string
    webSocketDebuggerUrl: string
  }[]
  const target = targets.find((item) => item.url.startsWith(`chrome-extension://${companionID}`))
  if (!target) throw new Error("The companion's worker is not running")
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  const answer = new Promise<unknown>((resolve) => {
    ws.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: { result?: { value?: unknown } } }
      if (message.id === 1) resolve(message.result?.result?.value)
    }
  })
  ws.onopen = () =>
    ws.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    )
  return answer.finally(() => ws.close())
}

try {
  const open = async (host: string) => {
    const opened = jsonOf(
      await callTool("tabs", { action: "new", url: `http://${host}.localhost:${site.port}/` }),
      Schema.Struct({ tab: Schema.Int }),
    )
    if (!opened) throw new Error("browse opened no tab")
    return opened.tab
  }
  const run = async (tab: number, expression: string) =>
    jsonOf(await callTool("eval", { tab, expression, world: "main" }), Schema.Unknown)
  const asked = (tab: number) => run(tab, "asked") as Promise<string[]>
  /** Asks and says how it went a moment later: "pending" when it reached Chrome (or waits in the viewer). */
  const ask = async (tab: number) => {
    await run(tab, "void ask()")
    await Bun.sleep(1_200)
    return (await asked(tab)).at(-1)
  }
  const stop = (tab: number) => run(tab, "stop.abort()")

  const shop = await open("loja")
  const bank = await open("banco")
  // The Chromium's own state depends on who is at this Mac: someone away, unless a check says otherwise.
  await until(
    async () => (await worker("globalThis.idle='idle';chrome.idle.queryState=async()=>globalThis.idle;1")) === 1,
    40_000,
    "the companion",
  )
  const resource = await broker.upsert({
    kind: "chrome",
    meta: { kind: "chrome", cdp: await relayEndpoint(), browse: "mcp-check", targetID: String(shop) },
    used: true,
  })
  let state: ChromeState | undefined
  let ws: WebSocket | undefined
  const take = async () => {
    await broker.control(resource.id, "take")
    const ticket = broker.ticket(resource.id, "control")
    const socket = new WebSocket(`ws://127.0.0.1:${ticket.loopbackPort}${ticket.path}/stream?ticket=${ticket.ticket}`)
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return
      const message = JSON.parse(event.data) as ResourceProtocol.ServerMessage
      // The adapter publishes exactly `ChromeState`.
      if (message.type === "meta") state = message.value as unknown as ChromeState
    }
    await until(() => socket.readyState === WebSocket.OPEN && !!state?.viewport, 10_000, "the viewer")
    ws = socket
  }
  const give = async () => {
    await broker.control(resource.id, "release")
    ws?.close()
  }
  const send = (event: ResourceProtocol.Input) => ws?.send(JSON.stringify({ type: "input", events: [event] }))
  const tap = (x = 100, y = 40) => {
    const size = state?.viewport ?? { width: 1, height: 1 }
    for (const phase of ["began", "ended"] as const)
      send({ type: "touch", phase, x: x / size.width, y: y / size.height })
  }
  const shown = (what = "the request in the viewer") => until(() => !!state?.passkey, 6_000, what)

  check("without control, a request is Chrome's", (await ask(shop)) === "pending" && !state?.passkey)
  await stop(shop)

  await take()
  // The first touch starts it, and the tap that asks is often that one.
  tap(600, 400)
  await Bun.sleep(700)
  tap()
  await shown()
  const origin = `http://loja.localhost:${site.port}`
  check("the controlled tab's request reaches the viewer", state?.passkey?.origin === origin, state?.passkey)
  send({ type: "passkey", id: state?.passkey?.id ?? "", action: "decline" })
  await until(async () => (await asked(shop)).at(-1) === "NotAllowedError", 5_000, "the refusal")
  await until(() => state?.passkey === null, 3_000, "the viewer to hear")
  check("another method: the page gets a person's no", true)

  tap()
  await shown()
  await stop(shop)
  await until(() => state?.passkey === null, 3_000, "the withdrawn request to go")
  check("a request the page withdraws leaves the viewer", true)

  // Another tab asks while this one is controlled.
  state = { ...state!, passkey: null }
  const other = await ask(bank)
  check("another tab's request never shows", state?.passkey === null, state?.passkey)
  check("it fails this once", other === "NotAllowedError", other)
  check("and the next one is Chrome's again", (await ask(bank)) === "pending")
  await stop(bank)
  check("this control shows no more requests", (await ask(shop)) === "pending" && state?.passkey === null)
  await stop(shop)
  await give()

  // Someone at the Mac, with that Chrome in front.
  await take()
  tap(600, 400)
  await Bun.sleep(1_100)
  await worker(
    "globalThis.idle='active';chrome.windows.getAll().then(([window])=>chrome.windows.update(window.id,{focused:true}))",
  )
  const focused = await worker("chrome.windows.getAll().then((all)=>all.some((window)=>window.focused))")
  // A change of focus or idleness is looked at again at once; here, where neither event comes, the next lease does it.
  tap(600, 400)
  await Bun.sleep(1_500)
  check(
    "someone uses this Chrome: every request is Chrome's",
    focused === true && (await ask(bank)) === "pending",
    focused,
  )
  await stop(bank)
  await worker("globalThis.idle='idle'")
  tap(600, 400)
  await Bun.sleep(1_500)
  tap()
  await shown("the request once they left")
  send({ type: "passkey", id: state?.passkey?.id ?? "", action: "approve" })
  await until(async () => (await asked(shop)).at(-1) === "NotAllowedError", 5_000, "the refusal")
  await until(
    async () => (await worker(`chrome.tabs.get(${shop}).then((tab)=>tab.active)`)) === true,
    5_000,
    "the tab in front",
  )
  check("approve at the Mac: the tab in front, and its next request is Chrome's", (await ask(shop)) === "pending")
  await stop(shop)
  await give()
  check("given back, a request is Chrome's", (await ask(shop)) === "pending")
  await stop(shop)

  // The server goes while the proxy is on and a request waits.
  await take()
  tap(600, 400)
  await Bun.sleep(700)
  tap()
  await shown()
  broker.close()
  await until(async () => (await asked(shop)).at(-1) !== "pending", 5_000, "the waiting request to end")
  check("the server gone, a request is Chrome's", (await ask(shop)) === "pending")
  await stop(shop)
  // No page or other extension gets in.
  const again = await serve()
  const refused = await Promise.all(
    [origin, "chrome-extension://afeafocngkodbmaipcngoamamfmekgfo", undefined].map((from) =>
      fetch(`http://127.0.0.1:${hub}/companion`, { headers: from ? { origin: from } : {} }).then((r) => r.status),
    ),
  )
  check(
    "only the extension connects",
    refused.every((status) => status === 404),
    refused,
  )
  again.close()
} finally {
  broker.close()
  void site.stop(true)
  await lab.stop()
}
console.log(failures.length === 0 ? "\nAll good" : `\n${failures.length} failed`)
process.exit(failures.length === 0 ? 0 : 1)

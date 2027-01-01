#!/usr/bin/env bun
/**
 * Logins end to end on the real browse (`docs/browse-handoff-remoto.md`, Login), isolated as `browse-lab.ts` says:
 * local pages like real sites' (a name field with nothing but its name, two screens, an iframe of another site, web
 * components, a code in boxes), the real broker and adapter, and a viewer in control that fills each one in. Checks
 * that the values arrive, that nothing is typed once the page changed, that the secrets are gone after the control is
 * returned (without cutting a login short), and that none of them is in what the viewer received, this process's
 * output or browse's logs. Every value is made up here.
 *
 *   bun script/browse-login-check.ts --browse <browse binary> --extension <unpacked extension, same version> \
 *     --chrome <Chromium or Chrome for Testing executable> [--port 19995]
 */
import fs from "node:fs/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { makeBrowseAdapter, type ChromeState } from "../src/resources/adapters/chrome-browse.js"
import { callTool, jsonOf, relayEndpoint } from "../src/resources/adapters/browse-relay.js"
import { createBroker } from "../src/resources/broker.js"
import type { ResourceProtocol } from "../src/resources/protocol.js"
import { Schema } from "effect"
import { alive, startLab, until } from "./browse-lab.js"

const { values: flags } = parseArgs({
  options: {
    browse: { type: "string" },
    extension: { type: "string" },
    chrome: { type: "string" },
    port: { type: "string", default: "19995" },
  },
})
if (!flags.browse || !flags.extension || !flags.chrome) throw new Error("--browse, --extension and --chrome are needed")

const mark = crypto.randomUUID().slice(0, 8)
const secret = { username: `ana-${mark}@exemplo.invalid`, password: `Sç ${mark} "'<x>`, code: "493817" }

const output: string[] = []
for (const method of ["log", "info", "warn", "error", "debug"] as const) {
  const write = console[method].bind(console)
  console[method] = (...args: unknown[]) => {
    output.push(args.map(String).join(" "))
    write(...args)
  }
}

/** What the pages were sent. */
const received: { path: string; body: string }[] = []
const pages: Record<string, string> = {
  "/login/identification": `<h1>Digite seu e-mail ou telefone</h1><form class=identification-form method=post action=/login/password><label for=u>E-mail ou telefone</label><input id=u name=identifier maxlength=120><button type=submit>Continuar</button><button type=button>Criar conta</button></form>`,
  "/login/password": `<form method=post action=/home><input name=user value=ana readonly><input id=p name=password type=password><button>Entrar</button></form>`,
  "/home": `<h1>Olá</h1>`,
  "/entrar": `<form id=f><input id=u name=email type=email><input id=p name=password type=password><button>Entrar</button></form><script>f.onsubmit=(e)=>{e.preventDefault();setTimeout(()=>{document.title='enviado '+p.value.length},1500)}</script>`,
  "/componentes/login": `<form><x-f id=a></x-f><x-f id=b></x-f></form><script>for(const [i,h] of [['a','<p></p><div><div><input name=user></div></div>'],['b','<div><div><input type=password></div></div>']])document.getElementById(i).attachShadow({mode:'open'}).innerHTML=h</script>`,
  "/codigo": `<h1>Código de verificação</h1><form>${"<input maxlength=1 inputmode=numeric size=1>".repeat(6)}</form><script>const b=[...document.querySelectorAll('input')];b.forEach((x,i)=>x.oninput=()=>b[i+1]?.focus())</script>`,
  "/pagar": `<h1>Pagamento</h1><iframe id=i width=600 height=300></iframe><script>i.src=location.origin.replace('loja','banco')+'/entrar'</script>`,
}

const lab = await startLab({
  browse: flags.browse,
  extension: flags.extension,
  chrome: flags.chrome,
  port: Number(flags.port),
})
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (request.method === "POST") received.push({ path: url.pathname, body: await request.text() })
    const page = pages[url.pathname]
    return new Response(page ? page + alive : "", {
      status: page ? 200 : 404,
      headers: { "content-type": "text/html; charset=utf-8" },
    })
  },
})
const broker = createBroker({ browse: makeBrowseAdapter(), machine: async () => undefined })
const failures: string[] = []
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures.push(name)
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`)
}
try {
  await broker.start({ port: 0 })
  const origin = `http://loja.localhost:${site.port}`
  const opened = jsonOf(
    await callTool("navigate", { url: `${origin}/login/identification` }),
    Schema.Struct({ tab: Schema.Int }),
  )
  if (!opened) throw new Error("browse opened no tab")
  const tab = opened.tab
  const resource = await broker.upsert({
    kind: "chrome",
    meta: { kind: "chrome", cdp: await relayEndpoint(), browse: "mcp-check", targetID: String(tab) },
    used: true,
  })
  const messages: ResourceProtocol.ServerMessage[] = []
  let state: ChromeState | undefined
  const connect = async () => {
    await broker.control(resource.id, "take")
    const ticket = broker.ticket(resource.id, "control")
    const ws = new WebSocket(`ws://127.0.0.1:${ticket.loopbackPort}${ticket.path}/stream?ticket=${ticket.ticket}`)
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return
      const message = JSON.parse(event.data) as ResourceProtocol.ServerMessage
      messages.push(message)
      // The adapter publishes exactly `ChromeState`.
      if (message.type === "meta") state = message.value as unknown as ChromeState
    }
    await until(() => ws.readyState === WebSocket.OPEN, 5_000, "the viewer")
    return ws
  }
  let ws = await connect()
  const send = (event: ResourceProtocol.Input) => ws.send(JSON.stringify({ type: "input", events: [event] }))
  const read = async (expression: string, frame?: string) =>
    jsonOf(await callTool("eval", { tab, expression, world: "main", ...(frame ? { frame } : {}) }), Schema.Unknown)
  const go = async (route: string) => {
    send({ type: "navigate", action: "url", url: origin + route })
    // A capture under way when the page changes may never answer (browse 0.5.2), and the viewer hears nothing until the
    // adapter gives it up (`browseSettings.callMs`).
    await until(() => state?.url === origin + route, 20_000, route)
  }
  const asks = (...fields: string[]) =>
    until(() => state?.login?.fields.join() === fields.join(), 20_000, `a login for ${fields.join()}`)
  const tap = async (expression: string, frame?: string) => {
    const [x, y, width, height] = (await read(
      `(()=>{const r=(${expression}).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,innerWidth,innerHeight]})()`,
    )) as [number, number, number, number]
    void frame
    for (const phase of ["began", "ended"] as const) send({ type: "touch", phase, x: x / width, y: y / height })
  }
  const login = async (input: Partial<typeof secret>, at?: { origin?: string }) => {
    const id = crypto.randomUUID()
    const started = performance.now()
    send({ type: "login", id, target: String(tab), origin: at?.origin ?? state?.login?.origin ?? "", ...input })
    const found = () => messages.find((message) => message.type === "login" && message.id === id)
    await until(() => found() !== undefined, 45_000, "the login's result")
    const message = found()
    return { result: message?.type === "login" ? message.result : "", ms: Math.round(performance.now() - started) }
  }

  // Two screens, a name field with nothing but its name.
  await asks("username")
  check("a name field is asked for before any tap", state?.login?.origin === origin, state?.login)
  const first = await login({ username: secret.username })
  check(`the user name is typed (${first.ms} ms)`, first.result === "filled", first)
  check("as it is", (await read("u.value")) === secret.username)
  await tap("document.querySelector('button')")
  await until(() => state?.url === `${origin}/login/password`, 20_000, "the second screen")
  await asks("password")
  const second = await login({ password: secret.password })
  check(`the password is typed (${second.ms} ms)`, second.result === "filled", second)
  // Sent and given back at once: the login still arrives whole.
  await tap("document.querySelector('button')")
  await Bun.sleep(100)
  await broker.control(resource.id, "release")
  ws.close()
  await until(() => received.length === 2, 5_000, "the login to arrive")
  const sent = new URLSearchParams(received[1]?.body)
  check("a login sent just before giving the tab back arrives whole", sent.get("password") === secret.password)

  // Filled, not sent, given back: emptied. Sent by a script that reads it later: emptied only after its time.
  ws = await connect()
  await go("/entrar")
  await asks("username", "password")
  check("both are typed", (await login(secret0(secret))).result === "filled")
  check(
    "the page has them",
    ((await read("[u.value,p.value]")) as string[]).join() === [secret.username, secret.password].join(),
  )
  const wrong = await login(secret0(secret), { origin: "https://banco.example" })
  check("another site than the page's gets nothing", wrong.result === "changed", wrong)
  const plain = performance.now()
  await broker.control(resource.id, "release")
  ws.close()
  check(
    `given back unsent, the password is gone (${Math.round(performance.now() - plain)} ms)`,
    (await read("p.value")) === "",
  )
  check("the user name stays", (await read("u.value")) === secret.username)
  ws = await connect()
  await asks("username", "password")
  await login(secret0(secret))
  await tap("document.querySelector('button')")
  await Bun.sleep(300)
  await broker.control(resource.id, "release")
  ws.close()
  check(
    "a script's login reads it before it is emptied",
    (await read("document.title")) === `enviado ${secret.password.length}`,
    await read("document.title"),
  )
  check("and then it is gone", (await read("p.value")) === "")
  ws = await connect()

  // A password typed with the keyboard.
  await go("/login/password")
  await asks("password")
  await tap("p")
  await until(() => state?.focus.field === "password", 5_000, "the focus")
  send({ type: "text", text: secret.password })
  await until(async () => (await read("p.value")) === secret.password, 10_000, "the typing")
  await broker.control(resource.id, "release")
  ws.close()
  check("a password typed with the keyboard is gone too", (await read("p.value")) === "")
  ws = await connect()

  await go("/componentes/login")
  await asks("username", "password")
  const components = await login(secret0(secret))
  const inner = (id: string) => `document.getElementById('${id}').shadowRoot.querySelector('input').value`
  check(
    "web components get theirs",
    ((await read(`[${inner("a")},${inner("b")}]`)) as string[]).join() === [secret.username, secret.password].join(),
    components,
  )

  await go("/codigo")
  await asks("code")
  const code = await login({ code: secret.code })
  check(
    "a code in boxes",
    (await read("[...document.querySelectorAll('input')].map(x=>x.value).join('')")) === secret.code,
    code,
  )

  await go("/pagar")
  await Bun.sleep(500)
  check("an iframe's login waits for the tap", !state?.login, state?.login)
  const bank = `http://banco.localhost:${site.port}`
  const [fx, fy, w, h] = (await read(
    "(()=>{const r=i.getBoundingClientRect();return [r.x+60,r.y+20,innerWidth,innerHeight]})()",
  )) as [number, number, number, number]
  for (const phase of ["began", "ended"] as const) send({ type: "touch", phase, x: fx / w, y: fy / h })
  await asks("username", "password")
  check(
    "an iframe's login is its own site's",
    state?.login?.origin === bank && state.login.embedded === true,
    state?.login,
  )
  const framed = await login(secret0(secret))
  check("and is typed there", (await read("p.value", "#i")) === secret.password, framed)
  await broker.control(resource.id, "release")
  ws.close()
  check("and emptied there", (await read("p.value", "#i")) === "")

  // Nothing of it anywhere but in the page.
  const logs = await fs
    .readdir(path.dirname(lab.relayLog))
    .then((names) => Promise.all(names.map((name) => Bun.file(path.join(path.dirname(lab.relayLog), name)).text())))
  const everything = { viewer: JSON.stringify(messages), output: output.join("\n"), logs: logs.join("\n") }
  for (const [where, text] of Object.entries(everything))
    check(`no value in the ${where} (${text.length} characters)`, !text.includes(mark) && !text.includes(secret.code))
} finally {
  broker.close()
  void site.stop(true)
  await lab.stop()
}
console.log(failures.length === 0 ? "\nAll good" : `\n${failures.length} failed`)
process.exit(failures.length === 0 ? 0 : 1)

function secret0(all: typeof secret) {
  return { username: all.username, password: all.password }
}

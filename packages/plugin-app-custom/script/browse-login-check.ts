#!/usr/bin/env bun
/**
 * Logins on the real browse (`docs/browse-handoff-remoto.md`, Logins), isolated as `browse-lab.ts` says: reads, fills
 * in and empties local pages like real sites', which is what the tests' fake browse cannot prove (selectors, refs,
 * iframes, typing). Every value is made up here, and none may reach browse's logs.
 *
 *   bun script/browse-login-check.ts --browse <browse binary> --extension <unpacked extension, same version> \
 *     --chrome <Chromium or Chrome for Testing executable> [--port 19995]
 */
import { Schema } from "effect"
import { parseArgs } from "node:util"
import { callTool, jsonOf } from "../src/resources/adapters/browse-relay.js"
import { evaluate, fillLogin, follow, PageFields, sweep } from "../src/resources/adapters/login.js"
import { pageScript } from "../src/resources/adapters/login-page.js"
import { startLab, until } from "./browse-lab.js"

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
const both = { username: `ana-${mark}@exemplo.invalid`, password: `Sç ${mark} "'<x>` }
const login = `<form id=f><input id=u name=email type=email><input id=p type=password><button>Entrar</button></form>`
/** The page, what Alexandre confirms there, and what then reads it back (`frame`: in that iframe, tapped first). */
const pages: Record<string, { html: string; values: Record<string, string>; read: string; frame?: string }> = {
  "/login/identification": {
    html: `<form><label for=u>E-mail ou telefone</label><input id=u name=identifier maxlength=120><button>Continuar</button></form>`,
    values: { username: both.username },
    read: "[u.value]",
  },
  "/entrar": { html: login, values: both, read: "[u.value,p.value]" },
  "/componentes/login": {
    html: `<form><x-f id=a></x-f><x-f id=b></x-f></form><script>for(const [i,h] of [['a','<p></p><div><div><input name=user></div></div>'],['b','<div><div><input type=password></div></div>']])document.getElementById(i).attachShadow({mode:'open'}).innerHTML=h</script>`,
    values: both,
    read: "[a,b].map((host)=>host.shadowRoot.querySelector('input').value)",
  },
  "/codigo": {
    html: `<h1>Código de verificação</h1><form>${"<input maxlength=1 inputmode=numeric>".repeat(6)}</form><script>const b=[...document.querySelectorAll('input')];b.forEach((x,i)=>x.oninput=()=>b[i+1]?.focus())</script>`,
    values: { code: "493817" },
    read: "[[...document.querySelectorAll('input')].map((x)=>x.value).join('')]",
  },
  "/pagar": {
    html: `<iframe id=i width=600 height=300></iframe><script>i.src=location.origin.replace('loja','banco')+'/entrar'</script>`,
    values: both,
    read: "[u.value,p.value]",
    frame: "#i",
  },
}

const lab = await startLab({ ...flags, port: Number(flags.port) } as Parameters<typeof startLab>[0])
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) =>
    new Response(pages[new URL(request.url).pathname]?.html, {
      headers: { "content-type": "text/html; charset=utf-8" },
    }),
})
const failures: string[] = []
const check = (name: string, ok: boolean) => {
  if (!ok) failures.push(name)
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
}
try {
  const Tab = Schema.Struct({ tab: Schema.Int })
  const tab = jsonOf(await callTool("navigate", { url: "about:blank" }), Tab)?.tab
  if (tab === undefined) throw new Error("browse opened no tab")
  const run = async (expression: string, frame?: string) =>
    jsonOf(await callTool("eval", { tab, expression, world: "main", ...(frame ? { frame } : {}) }), Schema.Unknown)
  const find = async () => {
    const page = jsonOf(await evaluate(tab, pageScript()), PageFields)
    return page && (await follow(tab, page)).login
  }
  for (const [route, page] of Object.entries(pages)) {
    await callTool("navigate", { tab, url: `http://loja.localhost:${site.port}${route}` })
    if (page.frame) await callTool("click", { tab, selector: `${page.frame} >> frame >> #u` })
    await until(async () => (await find()) !== undefined, 5_000, `a login on ${route}`)
    const found = await find()
    const origin = `http://${page.frame ? "banco" : "loja"}.localhost:${site.port}`
    check(`${route}: found at its own site`, found?.origin === origin)
    const event = { type: "login", id: "1", target: String(tab), origin, ...page.values } as const
    const elsewhere = await fillLogin(tab, { ...event, origin: "https://outro.example" }, found)
    check(`${route}: nothing typed for another site`, elsewhere === "changed")
    const result = await fillLogin(tab, event, found)
    const typed = JSON.stringify(await run(page.read, page.frame)) === JSON.stringify(Object.values(page.values))
    check(`${route}: typed as given`, result === "filled" && typed)
    await sweep(tab, [found?.frame], { sentAt: 0, stop: () => false })
    const left = (await run(page.read, page.frame)) as string[]
    check(`${route}: only the user name stays`, left.join("") === (page.values.username ?? ""))
  }
  const log = await Bun.file(lab.relayLog).text()
  check("no value in browse's log", log.length > 0 && !log.includes(mark) && !log.includes("493817"))
} finally {
  void site.stop(true)
  await lab.stop()
}
console.log(failures.length === 0 ? "\nAll good" : `\n${failures.length} failed`)
process.exit(failures.length === 0 ? 0 : 1)

import { afterEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { callTool, RelayError, relayPort, relayTokenFile } from "../src/resources/adapters/browse-relay"
import { browseSettings, makeBrowseAdapter } from "../src/resources/adapters/chrome-browse"
import { createBroker } from "../src/resources/broker"
import { sweepScript } from "../src/resources/adapters/login-page"
import { loginSettings } from "../src/resources/adapters/login"
import { browseEntry, fakeRelay, handoffEntry, refOf, token, useRelay, watch } from "./fixture/fake-browse"

/**
 * The browse adapter (`docs/browse-handoff-remoto.md`, rev. 2026-11-22) and its relay client against a
 * fake browse 0.1.5 relay, which lists every agent's tabs to every caller: a resource's own tabs and nothing else,
 * frames polled from `screenshot`, input through browse's tools, and the token kept out of every message.
 */

const saved = { ...browseSettings }
const savedLogin = { ...loginSettings }
const stops: (() => unknown)[] = []
afterEach(async () => {
  Object.assign(browseSettings, saved)
  Object.assign(loginSettings, savedLogin)
  for (const stop of stops.splice(0).toReversed()) await stop()
})

async function relay() {
  const fake = await fakeRelay()
  stops.push(fake.stop)
  stops.push(useRelay(fake))
  return fake
}

const A = "mcp-aaaa0001"
const B = "mcp-bbbb0002"
/** A's tabs are 10 and 12 (14 is a popup 10 opened); B's is 13 (16 its popup); 11 is lent and 15 the CLI's. */
const relayTabs = () => [
  { tab: 10, url: "http://127.0.0.1:5191/", title: "Entrar · Abacato", lastUsed: "2026-11-22T10:00:00Z" },
  { tab: 11, url: "https://mail.example/", title: "Caixa de entrada", lent: true },
  { tab: 12, url: "http://127.0.0.1:5191/ajuda", title: "Ajuda", id: "ajuda", lastUsed: "2026-11-22T10:05:00Z" },
  { tab: 13, url: "https://banco.example/extrato", title: "Extrato · Banco do Alexandre", group: "banco" },
  { tab: 14, url: "https://login.example/oauth", title: "Login", opener: 10 },
  { tab: 15, url: "https://cli.example/", title: "CLI" },
  { tab: 16, url: "https://banco.example/pix", title: "Pix", opener: 13 },
]

test("the relay client finds the relay's port and token where browse keeps them", async () => {
  const home = os.homedir()
  expect(relayTokenFile({})).toBe(path.join(home, ".local/share/browse/relay-token"))
  expect(relayTokenFile({ XDG_DATA_HOME: "/x/data" })).toBe("/x/data/browse/relay-token")
  expect(relayTokenFile({ XDG_DATA_HOME: "relative" })).toBe(path.join(home, ".local/share/browse/relay-token"))
  expect(relayTokenFile({ OPENCODE_BROWSER_HOME: "/x/browse", XDG_DATA_HOME: "/x/data" })).toBe("/x/browse/relay-token")
  expect(relayTokenFile({ OPENCODE_BROWSE_RELAY_TOKEN_FILE: "/x/token" })).toBe("/x/token")

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browse-state-"))
  stops.push(() => fs.rm(directory, { recursive: true, force: true }))
  const state = (pid: number) =>
    Bun.write(
      path.join(directory, "relays/19988/relay.json"),
      JSON.stringify({ port: 19993, configuredPort: 19988, pid, instanceId: "x", startedAt: "y" }),
    )
  const env = { OPENCODE_BROWSER_HOME: directory }
  expect(await relayPort(env)).toBe(19988)
  // A relay that found 19988 taken moved to a fallback port and said so; a dead one's record is ignored.
  await state(process.pid)
  expect(await relayPort(env)).toBe(19993)
  await state(999_999)
  expect(await relayPort(env)).toBe(19988)
  // OPENCODE_BROWSER_PORT pins it, as for browse's own clients.
  expect(await relayPort({ ...env, OPENCODE_BROWSER_PORT: "19995" })).toBe(19995)
})

test("a call goes with a key of its own; tool errors, a refused token and no relay fail apart", async () => {
  const fake = await relay()
  fake.state.tabs = relayTabs()
  await callTool("tabs", { action: "list" })
  expect(fake.calls).toEqual([{ name: "tabs", arguments: { action: "list" } }])
  expect(fake.keys[0]).toMatch(/^[0-9a-f-]{36}$/)
  // A tab that went away: the tool's own refusal.
  const refused = await callTool("click", { tab: 99, x: 1, y: 1 }).catch((error: unknown) => error)
  expect(refused).toBeInstanceOf(RelayError)
  expect(refused).toMatchObject({ reason: "tool", message: "Tab 99 is gone." })
  // An aborted call is stopped at the relay too (which takes down a card it shows).
  fake.state.hold.add("handoff")
  const controller = new AbortController()
  const waiting = callTool("handoff", { tab: 10, message: "x" }, { signal: controller.signal }).catch(
    (error: unknown) => error,
  )
  const deadline = Date.now() + 5_000
  while (fake.named("handoff").length === 0 && Date.now() < deadline) await Bun.sleep(5)
  controller.abort()
  expect(await waiting).toMatchObject({ reason: "cancelled" })
  while (fake.cancelled.length === 0 && Date.now() < deadline) await Bun.sleep(5)
  expect(fake.cancelled).toEqual([fake.keys.at(-1)!])

  // A wrong token: refused, and no message carries either token.
  await Bun.write(fake.tokenFile, "not-the-token\n")
  const wrong = (await callTool("tabs", {}).catch((error: unknown) => error)) as RelayError
  expect(wrong.reason).toBe("refused")
  expect(wrong.message).not.toContain("not-the-token")
  expect(wrong.message).not.toContain(token)
  await Bun.write(fake.tokenFile, `${token}\n`)
  // No relay listening: down, which the probe reads as stopped.
  fake.server.stop(true)
  expect(await callTool("tabs", {}).catch((error: unknown) => error)).toMatchObject({ reason: "down" })
})

test("one list per probe: each resource keeps its own tabs and their popups, never another's, and tells gone from stopped", async () => {
  const fake = await relay()
  fake.state.tabs = relayTabs()
  const adapter = makeBrowseAdapter()
  const a = browseEntry({ browse: A, targetID: "10" }, [10, 12])
  const b = browseEntry({ browse: B, targetID: "13" }, [13])
  const both = await adapter.probe([a, b])
  expect(fake.calls).toEqual([{ name: "tabs", arguments: { action: "list" } }])
  expect(both.get(a.id)).toEqual({
    status: "running",
    meta: {
      kind: "chrome",
      browse: A,
      cdp: fake.endpoint,
      targetID: "10",
      url: "http://127.0.0.1:5191/",
      title: "Entrar · Abacato",
    },
    // The popup its tab opened joins it; the lent tab, B's and the CLI's never do.
    tabs: [{ tab: 10 }, { tab: 12, id: "ajuda" }, { tab: 14 }],
  })
  expect(both.get(b.id)).toMatchObject({ meta: { targetID: "13" }, tabs: [{ tab: 13, group: "banco" }, { tab: 16 }] })
  const probe = async (entry: ReturnType<typeof browseEntry>) => (await adapter.probe([entry])).get(entry.id)
  // Its tab closed: the one of its own a call used last.
  expect(await probe(browseEntry({ browse: A, targetID: "99" }, [10, 12, 99]))).toMatchObject({
    meta: { targetID: "12" },
    tabs: [{ tab: 10 }, { tab: 12, id: "ajuda" }, { tab: 14 }],
  })
  // A popup another resource holds stays its.
  const held = await adapter.probe([a, browseEntry({ browse: "mcp-cccc0003", targetID: "14" }, [14])])
  expect(held.get(a.id)?.tabs).toEqual([{ tab: 10 }, { tab: 12, id: "ajuda" }])
  // An entry from before rev. 2026-11-22 holds the tab it followed.
  expect((await probe(browseEntry({ browse: A, targetID: "12" })))?.tabs).toEqual([{ tab: 12, id: "ajuda" }])
  // While a handoff waits only its tab counts.
  expect((await probe(handoffEntry({ browse: A, targetID: "10" }, [10, 12])))?.meta).toMatchObject({ targetID: "10" })
  expect((await probe(handoffEntry({ browse: A, targetID: "99" }, [12, 99])))?.status).toBe("stopped")

  // None of its tabs open is gone while a browser is connected; with none (asleep, restarting) its tabs stay.
  expect(await probe(browseEntry({ browse: A, targetID: "98" }, [98]))).toEqual({ status: "gone", tabs: [] })
  fake.state.tabs = []
  fake.state.connected = false
  expect(await probe(a)).toEqual({ status: "stopped" })
  // No relay says nothing about the tabs.
  fake.server.stop(true)
  expect(await probe(a)).toEqual({ status: "stopped" })

  // A tab a registration names, by integer or chosen id, followed by its integer once the relay lists it.
  const live = await relay()
  live.state.tabs = relayTabs()
  expect(await adapter.identify({ kind: "chrome", browse: A, targetID: "ajuda" })).toEqual({
    kind: "chrome",
    browse: A,
    targetID: "12",
    cdp: live.endpoint,
    url: "http://127.0.0.1:5191/ajuda",
    title: "Ajuda",
  })
  expect(await adapter.identify({ kind: "chrome", browse: A, targetID: "13" })).toMatchObject({ targetID: "13" })
  await expect(adapter.identify({ kind: "chrome", browse: A, targetID: "inbox" })).rejects.toThrow(
    "A aba do handoff não está aberta.",
  )
})

test("the viewer gets frames in CSS pixels, the page's state and its own tabs; input goes through browse's tools", async () => {
  Object.assign(browseSettings, { controlledMs: 10, watchingMs: 10, stateMs: 0, holdMs: 60_000 })
  const fake = await relay()
  fake.state.tabs = relayTabs()
  // A page browse scaled down to half (past its 8000 px limit): frames are half the CSS size.
  fake.state.view = { width: 1280, height: 800, scale: 0.5 }
  fake.state.page = {
    url: "http://127.0.0.1:5191/",
    title: "Entrar · Abacato",
    canGoBack: true,
    canGoForward: false,
    focus: { editable: false },
  }
  const adapter = makeBrowseAdapter()
  const entry = browseEntry({ browse: A, targetID: "10" }, [10, 12])
  const viewer = watch(adapter, entry)
  stops.push(() => viewer.stop())
  await viewer.until(() => viewer.frames.length > 0 && viewer.states.at(-1)?.url !== "")
  expect(viewer.states.at(-1)).toEqual({
    url: "http://127.0.0.1:5191/",
    title: "Entrar · Abacato",
    canGoBack: true,
    canGoForward: false,
    targetID: "10",
    tabs: [
      { id: "10", title: "Entrar · Abacato", url: "http://127.0.0.1:5191/" },
      { id: "12", title: "Ajuda", url: "http://127.0.0.1:5191/ajuda" },
    ],
    focus: { editable: false },
    editTaps: 0,
    login: null,
    passkey: null,
    viewport: { width: 1280, height: 800 },
  })
  // An unchanged page is not sent again.
  const shots = fake.named("screenshot").length
  await viewer.until(() => fake.named("screenshot").length >= shots + 3)
  expect(viewer.frames).toHaveLength(1)
  // A page slow to answer what it shows (address, focus) never holds its picture.
  fake.state.hold.add("eval")
  const reads = fake.named("eval").length
  await viewer.until(() => fake.named("eval").length > reads)
  fake.state.frame = "frame-2"
  await viewer.until(() => viewer.frames.length === 2)
  fake.release()
  expect(fake.named("screenshot").at(-1)?.arguments).toEqual({ tab: 10, format: "jpeg", quality: 70, scale: "css" })

  // A tap clicks in CSS pixels; on a field it tells the viewer to open the keyboard.
  fake.state.page = { ...fake.state.page, focus: { editable: true, field: "password" } }
  await adapter.input(entry, { type: "touch", phase: "began", x: 0.5, y: 0.25 })
  await adapter.input(entry, { type: "touch", phase: "ended", x: 0.5, y: 0.25 })
  expect(fake.named("click").map((call) => call.arguments)).toEqual([{ tab: 10, x: 640, y: 200 }])
  await viewer.until(() => viewer.states.at(-1)?.editTaps === 1)
  expect(viewer.states.at(-1)?.focus).toEqual({ editable: true, field: "password" })
  // A finger that moves scrolls the page the other way, like a phone browser; held first, it drags.
  await adapter.input(entry, { type: "touch", phase: "began", x: 0.5, y: 0.5 })
  await adapter.input(entry, { type: "touch", phase: "moved", x: 0.5, y: 0.4 })
  await adapter.input(entry, { type: "touch", phase: "ended", x: 0.5, y: 0.4 })
  browseSettings.holdMs = 0
  await adapter.input(entry, { type: "touch", phase: "began", x: 0.1, y: 0.1 })
  await adapter.input(entry, { type: "touch", phase: "moved", x: 0.3, y: 0.1 })
  await adapter.input(entry, { type: "touch", phase: "ended", x: 0.3, y: 0.1 })
  expect(fake.named("scroll").map((call) => call.arguments)).toEqual([{ tab: 10, deltaX: 0, deltaY: 80 }])
  expect(fake.named("drag").map((call) => call.arguments)).toEqual([
    { tab: 10, from: { x: 128, y: 80 }, to: { x: 384, y: 80 } },
  ])
  expect(fake.named("click")).toHaveLength(1)
  // A trackpad's flood of wheel events becomes one call per turn, with their deltas summed.
  fake.state.hold.add("scroll")
  for (const dy of [0.1, 0.1, 0.05]) await adapter.input(entry, { type: "scroll", x: 0.5, y: 0.5, dx: 0, dy })
  const held = Date.now() + 5_000
  while (fake.named("scroll").length < 2 && Date.now() < held) await Bun.sleep(5)
  await adapter.input(entry, { type: "scroll", x: 0.5, y: 0.5, dx: 0.01, dy: 0 })
  fake.release()
  await viewer.until(() => fake.named("scroll").length === 3)
  expect(fake.named("scroll").map((call) => call.arguments)).toEqual([
    { tab: 10, deltaX: 0, deltaY: 80 },
    { tab: 10, deltaX: 0, deltaY: 80 },
    { tab: 10, deltaX: 12.8, deltaY: 120 },
  ])
  // Keys, text and navigation.
  await adapter.input(entry, { type: "key", key: "a", modifiers: ["meta", "shift"] })
  await adapter.input(entry, { type: "key", key: "Enter" })
  await adapter.input(entry, { type: "text", text: "senha-falsa" })
  await adapter.input(entry, { type: "navigate", action: "url", url: "127.0.0.1:5191/ajuda" })
  await adapter.input(entry, { type: "navigate", action: "reload" })
  await adapter.input(entry, { type: "button", button: "back" })
  expect(fake.named("press").map((call) => call.arguments)).toEqual([
    { tab: 10, key: "Meta+Shift+a" },
    { tab: 10, key: "Enter" },
  ])
  expect(fake.named("type").map((call) => call.arguments)).toEqual([{ tab: 10, text: "senha-falsa" }])
  expect(fake.named("navigate").map((call) => call.arguments)).toEqual([
    { tab: 10, url: "http://127.0.0.1:5191/ajuda", waitUntil: "commit" },
    { tab: 10, action: "reload", waitUntil: "commit" },
    { tab: 10, action: "back", waitUntil: "commit" },
  ])
  // Another of its tabs from the tab menu; never another session's, nor a lent or CLI tab it does not hold.
  for (const target of ["13", "11", "15", "12"]) await adapter.input(entry, { type: "navigate", action: "tab", target })
  await viewer.until(
    () => viewer.states.at(-1)?.targetID === "12" && fake.named("screenshot").at(-1)?.arguments.tab === 12,
  )
  expect(new Set(fake.calls.map((call) => call.arguments.tab).filter((tab) => tab !== undefined))).toEqual(
    new Set([10, 12]),
  )
  // The resource gains a tab (the hub tells the view): Alexandre's pick stays, and the tab menu shows it.
  const grown = { ...entry, tabs: [{ tab: 10 }, { tab: 12 }, { tab: 14 }] }
  await adapter.update(grown)
  await viewer.until(() => viewer.states.at(-1)?.tabs.length === 3)
  expect(viewer.states.at(-1)?.targetID).toBe("12")
  // His pick goes to another session: the view follows the resource's tab again.
  await adapter.update({ ...grown, tabs: [{ tab: 10 }, { tab: 14 }] })
  await viewer.until(() => viewer.states.at(-1)?.targetID === "10" && viewer.states.at(-1)?.tabs.length === 2)
  expect(JSON.stringify(viewer.states)).not.toContain(token)
})

test("while a handoff waits the viewer keeps to its tab, cannot navigate, and ends when that tab closes", async () => {
  Object.assign(browseSettings, { controlledMs: 10, watchingMs: 10, stateMs: 0 })
  const fake = await relay()
  fake.state.tabs = relayTabs()
  const adapter = makeBrowseAdapter()
  const free = browseEntry({ browse: A, targetID: "12" }, [10, 12])
  const viewer = watch(adapter, free)
  stops.push(() => viewer.stop())
  await viewer.until(() => viewer.states.at(-1)?.tabs.length === 2)
  // A handoff starts on tab 10 (the hub calls `update` with the entry's handoff and locks): only that tab, no navigation.
  const locked = handoffEntry({ browse: A, targetID: "10" }, [10, 12])
  await adapter.update(locked)
  await viewer.until(
    () => viewer.states.at(-1)?.targetID === "10" && fake.named("screenshot").at(-1)?.arguments.tab === 10,
  )
  expect(viewer.states.at(-1)?.tabs.map((tab) => tab.id)).toEqual(["10"])
  const navigations = fake.named("navigate").length
  for (const action of ["url", "back", "forward", "reload", "tab"] as const)
    await expect(
      adapter.input(locked, { type: "navigate", action, url: "https://example.com", target: "12" }),
    ).rejects.toThrow("not_allowed")
  await expect(adapter.input(locked, { type: "button", button: "back" })).rejects.toThrow("not_allowed")
  expect(fake.named("navigate")).toHaveLength(navigations)
  // Touches still go to its page: Continue is a click on the card.
  await adapter.input(locked, { type: "touch", phase: "began", x: 0.95, y: 0.9 })
  await adapter.input(locked, { type: "touch", phase: "ended", x: 0.95, y: 0.9 })
  expect(fake.named("click").at(-1)?.arguments).toEqual({ tab: 10, x: 1216, y: 720 })
  // The handoff's tab closing ends the stream: it has no replacement.
  fake.state.tabs = fake.state.tabs.filter((tab) => tab.tab !== 10)
  expect(await viewer.streaming).toEqual(new Error("A aba do handoff foi fechada."))

  // Without a handoff, a followed tab that closes gives way to the one of its own a call used last.
  fake.state.tabs = relayTabs()
  await adapter.forget(free)
  const other = watch(adapter, browseEntry({ browse: A, targetID: "12" }, [10, 12, 15]))
  stops.push(() => other.stop())
  await other.until(() => other.states.at(-1)?.targetID === "12")
  // 10 was used; 15, newer, never was.
  fake.state.tabs = fake.state.tabs.filter((tab) => tab.tab !== 12)
  await other.until(() => other.states.at(-1)?.targetID === "10")
  expect((await adapter.snapshot(free)).mime).toBe("image/jpeg")
  expect(fake.named("screenshot").filter((call) => call.arguments.quality === 80)).toEqual([
    { name: "screenshot", arguments: { tab: 10, format: "jpeg", quality: 80, scale: "css" } },
  ])
})

test("a login is typed only in the tab, site and fields Alexandre saw, and its secrets go when control ends", async () => {
  Object.assign(browseSettings, { controlledMs: 10, watchingMs: 10, stateMs: 0 })
  Object.assign(loginSettings, { pollMs: 5, settleMs: 60, sentMs: 60_000 })
  const fake = await relay()
  fake.state.tabs = relayTabs()
  const asks = {
    url: "http://127.0.0.1:5191/",
    title: "Entrar",
    canGoBack: false,
    canGoForward: false,
    focus: { editable: false },
    login: { fields: ["username", "password"], paths: { username: "#u", password: "#p" }, boxes: false },
  }
  fake.state.page = asks
  const adapter = makeBrowseAdapter()
  // Opened while the handoff already waits, as from its notification.
  const entry = handoffEntry({ browse: A, targetID: "10" }, [10])
  const viewer = watch(adapter, entry)
  stops.push(() => viewer.stop())
  const shown = () => viewer.states.at(-1)?.login
  await viewer.until(() => !!shown())
  // The viewer learns the site and what it asks for, never where the fields are.
  expect(shown()).toEqual({ origin: "http://127.0.0.1:5191", fields: ["username", "password"] })
  const event = {
    type: "login",
    id: "1",
    target: "10",
    origin: "http://127.0.0.1:5191",
    username: "ana",
    password: "Senha-Falsa-1",
  } as const

  // Another tab or site, a field the page no longer asks for, or one that is not the one found: nothing is typed.
  expect(await adapter.login(entry, { ...event, target: "12" })).toBe("changed")
  expect(await adapter.login(entry, { ...event, origin: "https://banco.example" })).toBe("changed")
  expect(await adapter.login(entry, { ...event, code: "123456" })).toBe("changed")
  fake.state.login.confirmed = false
  expect(await adapter.login(entry, event)).toBe("changed")
  fake.state.login.confirmed = true
  // The page went to another site after the viewer last heard of it.
  browseSettings.stateMs = 60_000
  await Bun.sleep(30)
  fake.state.page = { ...asks, url: "https://falso.example/" }
  expect(await adapter.login(entry, event)).toBe("changed")
  expect([...fake.named("fill"), ...fake.named("type")]).toEqual([])
  fake.state.page = asks
  browseSettings.stateMs = 0
  await viewer.until(() => shown()?.origin === "http://127.0.0.1:5191")

  expect(await adapter.login(entry, event)).toBe("filled")
  expect(fake.named("fill").map((call) => call.arguments)).toEqual([
    {
      tab: 10,
      fields: [
        { ref: refOf("#u"), value: "ana" },
        { ref: refOf("#p"), value: "Senha-Falsa-1" },
      ],
    },
  ])
  const sweeps = () => fake.named("eval").filter((call) => call.arguments.expression === sweepScript(true)).length
  // Sent a moment ago: the page gets its time to move on; a password still there after it is emptied.
  fake.state.login.left = 1
  await adapter.input(entry, { type: "key", key: "Enter" })
  const before = Date.now()
  await adapter.released(entry)
  expect([fake.state.login.left, sweeps()]).toEqual([0, 1])
  expect(Date.now() - before).toBeGreaterThanOrEqual(50)
  // Given back once more with nothing typed since: the page is left alone.
  await adapter.released(entry)
  expect(sweeps()).toBe(1)
  // A password typed with the keyboard is emptied too.
  fake.state.page = { ...asks, focus: { editable: true, field: "password" } }
  await viewer.until(() => viewer.states.at(-1)?.focus.field === "password")
  await adapter.input(entry, { type: "text", text: "Senha-Falsa-2" })
  fake.state.login.left = 1
  await adapter.released(entry)
  expect(sweeps()).toBe(2)
  expect(JSON.stringify(viewer.states)).not.toContain("Senha-Falsa")
})

test("a page read before a newer one never brings its login or focus back, however late it answers", async () => {
  const fake = await relay()
  Object.assign(browseSettings, { watchingMs: 5, controlledMs: 5, activeMs: 5, stateMs: 20 })
  fake.state.tabs = [{ tab: 10, url: "https://site.example/entrar", title: "Entrar" }]
  const step = (field: string) => ({
    url: `https://site.example/${field}`,
    title: field,
    canGoBack: false,
    canGoForward: false,
    focus: { editable: true, field },
    login: { fields: [field], paths: { [field]: "#f" }, boxes: false },
  })
  fake.state.page = step("username")
  const adapter = makeBrowseAdapter()
  const entry = browseEntry({ browse: A, targetID: "10" }, [10])
  const viewer = watch(adapter, entry)
  stops.push(() => viewer.stop())
  const asked = () => viewer.states.at(-1)?.login?.fields[0]
  await viewer.until(() => asked() === "username")

  const old = fake.late("eval")
  await old.taken
  fake.state.page = step("password")
  await adapter.input(entry, { type: "key", key: "Enter" })
  await viewer.until(() => asked() === "password")
  const since = viewer.states.length
  old.deliver()
  await viewer.until(() => viewer.states.at(-1)?.url === "https://site.example/password")
  expect(viewer.states.slice(since).map((state) => [state.login?.fields, state.focus.field])).not.toContainEqual([
    ["username"],
    "username",
  ])
})

test("a capture Chrome never answers is given up and tried again: the viewer's stream goes on", async () => {
  const fake = await relay()
  Object.assign(browseSettings, { watchingMs: 5, shotMs: 40 })
  fake.state.tabs = [{ tab: 10, url: "https://site.example/", title: "Site" }]
  const viewer = watch(makeBrowseAdapter(), browseEntry({ browse: A, targetID: "10" }, [10]))
  stops.push(() => viewer.stop())
  await viewer.until(() => viewer.frames.length === 1)
  const stuck = fake.late("screenshot")
  await stuck.taken
  fake.state.frame = "frame-2"
  await viewer.until(() => viewer.frames.length === 2)
  expect(viewer.notices).toEqual(["O navegador está demorando a entregar a imagem da aba."])
  stuck.deliver()
})

test("a login inside another site's iframe is read and typed there, and named by its own origin", async () => {
  Object.assign(browseSettings, { controlledMs: 10, watchingMs: 10, stateMs: 0 })
  const fake = await relay()
  fake.state.tabs = relayTabs()
  const state = { url: "http://127.0.0.1:5191/", title: "Pagar", canGoBack: false, canGoForward: false }
  fake.state.page = { ...state, focus: { editable: true, field: "text" }, inner: "#frame" }
  fake.state.frames["#frame"] = {
    origin: "https://login.banco.example",
    focus: { editable: true, field: "one-time-code" },
    login: { fields: ["code"], paths: { code: "#c" }, boxes: true },
  }
  const adapter = makeBrowseAdapter()
  const entry = browseEntry({ browse: A, targetID: "10" }, [10])
  const viewer = watch(adapter, entry)
  stops.push(() => viewer.stop())
  await viewer.until(() => !!viewer.states.at(-1)?.login)
  const origin = "https://login.banco.example"
  expect(viewer.states.at(-1)?.login).toEqual({ origin, embedded: true, fields: ["code"] })
  expect(viewer.states.at(-1)?.focus).toEqual({ editable: true, field: "one-time-code", origin })
  expect(await adapter.login(entry, { type: "login", id: "1", target: "10", origin, code: "123456" })).toBe("filled")
  // A code in boxes is typed from the first one on.
  expect(fake.named("type").map((call) => call.arguments)).toEqual([
    { tab: 10, ref: refOf("#frame >> frame >> #c"), text: "123456" },
  ])
  expect(fake.named("fill")).toEqual([])
})

/** The real broker and browse adapter over the fake relay, as the plugin registers sessions' browse calls. */
async function brokerOver(fake: Awaited<ReturnType<typeof relay>>, file: string) {
  const broker = createBroker({ browse: makeBrowseAdapter(), file, machine: async () => undefined })
  stops.push(() => broker.close())
  const use = (browse: string, targetID: string) =>
    broker.upsert({ kind: "chrome", meta: { kind: "chrome", cdp: fake.endpoint, browse, targetID }, used: true })
  const held = (browse: string) =>
    broker
      .tabs(`chrome:browse:${browse}`)
      .map((item) => item.tab)
      .toSorted((a, b) => a - b)
  const followed = (browse: string) => {
    const meta = broker.get(`chrome:browse:${browse}`).meta
    return meta.kind === "chrome" ? meta.targetID : undefined
  }
  return { broker, use, held, followed }
}

test("sessions sharing the relay: each resource holds the tabs its calls named or opened, and a tab is one's at a time", async () => {
  const fake = await relay()
  fake.state.tabs = relayTabs()
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browse-tabs-"))
  stops.push(() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, "resources.json")
  const { broker, use, held, followed } = await brokerOver(fake, file)
  await use(A, "10")
  // A chosen id is followed, and held, as browse's integer.
  await use(A, "ajuda")
  await use(B, "13")
  await broker.probe()
  expect([held(A), followed(A)]).toEqual([[10, 12, 14], "12"])
  expect([held(B), followed(B)]).toEqual([[13, 16], "13"])
  // B uses A's tab: it moves to B, which follows it; A keeps the rest.
  await use(B, "10")
  await broker.probe()
  expect([held(A), followed(A)]).toEqual([[12, 14], "12"])
  expect([held(B), followed(B)]).toEqual([[10, 13, 16], "10"])
  // A chosen id the relay does not list changes nothing.
  await use(A, "inbox")
  expect([held(A), followed(A)]).toEqual([[12, 14], "12"])

  // While Alexandre controls A the locks name its tabs, for the plugin to refuse every session's calls on them.
  await broker.control(`chrome:browse:${A}`, "take")
  expect(broker.locks().map((lock) => lock.tabs)).toEqual([[{ tab: 12, id: "ajuda" }, { tab: 14 }]])

  // Tabs survive a restart of the server.
  const deadline = Date.now() + 5_000
  while (
    !(
      await Bun.file(file)
        .text()
        .catch(() => "")
    ).includes('"tab":10') &&
    Date.now() < deadline
  )
    await Bun.sleep(20)
  const restarted = await brokerOver(fake, file)
  await restarted.broker.start()
  expect(restarted.held(B)).toEqual([10, 13, 16])
})

test("registrations while a probe runs are kept: their tabs stay, and a resource they gave a tab is not removed", async () => {
  const fake = await relay()
  fake.state.tabs = [...relayTabs(), { tab: 98, url: "https://loja.example/", title: "Loja" }]
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browse-tabs-"))
  stops.push(() => fs.rm(directory, { recursive: true, force: true }))
  const { broker, use, held, followed } = await brokerOver(fake, path.join(directory, "resources.json"))
  await use(A, "98")
  await use(B, "10")
  await broker.probe()
  // A's only tab closes, and a probe starts: it will find A gone and B as it was. Meanwhile A names 12 and B 13.
  fake.state.tabs = relayTabs()
  fake.state.hold.add("tabs")
  const lists = fake.named("tabs").length
  const probing = broker.probe()
  const deadline = Date.now() + 5_000
  while (fake.named("tabs").length === lists && Date.now() < deadline) await Bun.sleep(5)
  await use(A, "12")
  await use(B, "13")
  fake.release()
  await probing
  await broker.probe()
  expect([held(A), followed(A)]).toEqual([[12], "12"])
  expect([held(B), followed(B)]).toEqual([[10, 13, 14, 16], "13"])
})

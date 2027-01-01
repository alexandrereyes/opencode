import { afterEach, expect, spyOn, test } from "bun:test"
import { Schema } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Adapter, Entry } from "../src/resources/adapters/types"
import { createBroker, type BrokerEvent } from "../src/resources/broker"
import { externalAddresses, machineID, makeMachine, parsePlatformUUID } from "../src/resources/machine"
import { ResourceProtocol } from "../src/resources/protocol"
import { Resources } from "../src/resources/rpc"

/** The broker side of `docs/browse-handoff-remoto.md`, with an adapter that stands for the browse relay. */

const jpegPixel = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z",
  "base64",
)
const platform = "8B2D5C1E-4F3A-4B6C-9D8E-7F6A5B4C3D2E"

function fakeChrome() {
  const inputs: ResourceProtocol.Input[] = []
  const forgotten: string[] = []
  const updated: Entry[] = []
  const state = {
    tab: true as boolean,
    inputFails: false,
    gone: new Set<string>(),
    /** What `released` waits for (the secrets left in the page). */
    clearing: Promise.resolve(),
    /** What a login waits for while it is typed. */
    typing: Promise.resolve(),
  }
  const order: string[] = []
  const adapter: Adapter = {
    // A browse session the relay no longer lists is `gone`.
    probe: async (entries) =>
      new Map(
        entries.map((entry) => [
          entry.id,
          { status: entry.meta.kind === "chrome" && state.gone.has(entry.meta.browse ?? "") ? "gone" : "running" },
        ]),
      ),
    snapshot: async () => ({ mime: "image/jpeg", data: new Uint8Array(jpegPixel), width: 1, height: 1 }),
    stream: async (_entry, sink, signal) => {
      sink.hello({ format: "jpeg", width: 1, height: 1 })
      sink.frame(new Uint8Array(jpegPixel), { capturedAt: 1 })
      await new Promise((resolve) => signal.addEventListener("abort", resolve))
    },
    input: async (_entry, event) => {
      if (state.inputFails) throw new Error("Input.insertText failed")
      inputs.push(event)
    },
    login: async (_entry, event) => {
      await state.typing
      inputs.push(event)
      order.push("typed")
      return "filled"
    },
    released: () => {
      order.push("cleared")
      return state.clearing
    },
    identify: async (meta) => {
      if (meta.kind !== "chrome" || !meta.browse) return meta
      if (!state.tab) throw new Error("A sessão do browse não tem aba aberta.")
      return { ...meta, targetID: meta.targetID ?? "1", url: "http://127.0.0.1:5191/", title: "Entrar · Abacato" }
    },
    forget: async (entry) => void forgotten.push(entry.id),
    update: async (entry) => void updated.push(entry),
  }
  return { adapter, inputs, forgotten, updated, order, state }
}

const closers: (() => unknown)[] = []
const directories: string[] = []
afterEach(async () => {
  closers.splice(0).forEach((close) => close())
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })))
})

async function serve(machine = async (_cdp: string | undefined) => machineID(platform) as string | undefined) {
  const fake = fakeChrome()
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "browse-handoff-broker-"))
  directories.push(directory)
  const file = path.join(directory, "resources.json")
  const broker = createBroker({ browse: fake.adapter, file, machine })
  closers.push(broker.close)
  await broker.start({ port: 0 })
  const events: BrokerEvent[] = []
  broker.listen((event) => events.push(event))
  const url = (id: string, capability: "view" | "control", action = "stream", scheme = "ws") => {
    const ticket = broker.ticket(id, capability)
    return `${scheme}://127.0.0.1:${ticket.loopbackPort}${ticket.path}/${action}?ticket=${ticket.ticket}`
  }
  return { broker, fake, file, events, url }
}

const register = {
  kind: "chrome" as const,
  meta: { kind: "chrome" as const, cdp: "http://127.0.0.1:19988", browse: "login" },
  purpose: "Entre com a senha",
  owner: { sessionID: "ses_child", rootSessionID: "ses_root", agent: "build" },
  used: true,
  capabilities: { navigation: false, tabs: false, focus: true, control: true },
  handoff: { id: "brw_1", sessionID: "ses_child", message: "Entre com a senha", since: 5 },
}

function socket(url: string) {
  const ws = new WebSocket(url)
  ws.binaryType = "arraybuffer"
  const messages: (ResourceProtocol.ServerMessage | Uint8Array)[] = []
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve()))
  ws.onmessage = (event) =>
    void messages.push(typeof event.data === "string" ? JSON.parse(event.data) : new Uint8Array(event.data))
  const next = async (predicate: (message: ResourceProtocol.ServerMessage) => boolean) => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const found = messages.find(
        (message): message is ResourceProtocol.ServerMessage => !(message instanceof Uint8Array) && predicate(message),
      )
      if (found) return found
      await Bun.sleep(10)
    }
    throw new Error(`message not received; got ${JSON.stringify(messages.filter((m) => !(m instanceof Uint8Array)))}`)
  }
  return { ws, messages, next, closed, opened: new Promise((resolve) => (ws.onopen = resolve)) }
}

test("a handoff's resource has its own ID, label, capabilities, handoff and machine, which are never persisted", async () => {
  const { broker, fake, file, events, url } = await serve()
  const resource = await broker.upsert(register)
  expect(resource).toMatchObject({
    id: "chrome:browse:login",
    kind: "chrome",
    label: "Navegador · 127.0.0.1:5191",
    purpose: "Entre com a senha",
    owner: { sessionID: "ses_child", rootSessionID: "ses_root", agent: "build" },
    meta: { kind: "chrome", cdp: "http://127.0.0.1:19988", browse: "login", targetID: "1" },
    capabilities: { navigation: false, tabs: false, focus: true, control: true },
    handoff: {
      id: "brw_1",
      sessionID: "ses_child",
      message: "Entre com a senha",
      since: 5,
      machine: machineID(platform),
    },
  })
  expect(Schema.decodeUnknownSync(Resources.Resource)(resource)).toBeDefined()
  expect(broker.list().map((item) => item.id)).toEqual(["chrome:browse:login"])
  // The browse session's resource is persisted (rev. 2026-11-09: it lasts as long as the session), never its handoff,
  // locks or machine.
  const deadline = Date.now() + 5_000
  while (!(await Bun.file(file).exists()) && Date.now() < deadline) await Bun.sleep(20)
  await Bun.sleep(50)
  const stored: Entry[] = await Bun.file(file).json()
  expect(stored.map((entry) => entry.id)).toEqual(["chrome:browse:login"])
  expect(stored[0]).not.toHaveProperty("handoff")
  expect(stored[0]).not.toHaveProperty("capabilities")
  expect(stored[0]).not.toHaveProperty("machine")
})

test("without the handoff's tab, or without a relay on loopback that only this Mac reaches, it is refused or anonymous", async () => {
  const { broker, fake, file, events, url } = await serve(async () => undefined)
  fake.state.tab = false
  const refused = await broker.upsert(register).catch((error: unknown) => error)
  expect(refused).toEqual(new Error("A sessão do browse não tem aba aberta."))
  expect(broker.list()).toEqual([])
  fake.state.tab = true
  expect((await broker.upsert(register)).handoff).toEqual({
    id: "brw_1",
    sessionID: "ses_child",
    message: "Entre com a senha",
    since: 5,
  })
})

test("the machine identity needs this Mac's UUID and a relay that refuses every outside address", async () => {
  expect(parsePlatformUUID(`  "IOPlatformSerialNumber" = "X"\n  "IOPlatformUUID" = "${platform}"\n`)).toBe(platform)
  expect(parsePlatformUUID("nothing")).toBeUndefined()
  const tried: string[] = []
  const open = new Set<string>()
  const machine = makeMachine({
    platformUUID: async () => platform,
    addresses: () => ["192.168.0.10", "2804:14c::1"],
    accepts: async (address, port) => {
      tried.push(`${address}:${port}`)
      return open.has(address)
    },
  })
  expect(await machine("http://127.0.0.1:19988")).toBe(machineID(platform))
  expect(tried).toEqual(["192.168.0.10:19988", "2804:14c::1:19988"])
  // `browse set hostname 0.0.0.0`: other machines could pair their browsers.
  open.add("192.168.0.10")
  expect(await machine("http://127.0.0.1:19988")).toBeUndefined()
  open.clear()
  // A relay that is not on loopback, or a machine that is no Mac, has no identity to offer.
  expect(await machine("http://10.0.0.5:19988")).toBeUndefined()
  expect(await machine(undefined)).toBeUndefined()
  expect(await makeMachine({ platformUUID: async () => undefined, addresses: () => [] })("http://127.0.0.1:1")).toBe(
    undefined,
  )
  // Link-local IPv6 needs a scope and is never how another machine pairs; loopback is internal.
  expect(
    externalAddresses({
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "", mac: "", cidr: null }],
      en0: [
        { address: "fe80::1", family: "IPv6", internal: false, netmask: "", mac: "", cidr: null, scopeid: 4 },
        { address: "192.168.0.10", family: "IPv4", internal: false, netmask: "", mac: "", cidr: null },
      ],
    }),
  ).toEqual(["192.168.0.10"])
})

test("navigation and tab switching are refused with not_allowed and never applied; the rest goes through", async () => {
  const { broker, fake, file, events, url } = await serve()
  const resource = await broker.upsert(register)
  await broker.control(resource.id, "take")
  const viewer = socket(url(resource.id, "control"))
  await viewer.opened
  await viewer.next((message) => message.type === "hello")
  const refused: ResourceProtocol.Input[] = [
    { type: "navigate", action: "url", url: "https://example.com" },
    { type: "navigate", action: "back" },
    { type: "navigate", action: "forward" },
    { type: "navigate", action: "reload" },
    { type: "navigate", action: "tab", target: "2" },
    { type: "button", button: "back" },
  ]
  for (const event of refused) {
    viewer.ws.send(
      JSON.stringify({ type: "input", events: [{ type: "touch", phase: "began", x: 0.1, y: 0.1 }, event] }),
    )
  }
  await Bun.sleep(50)
  expect(viewer.messages.filter((m) => !(m instanceof Uint8Array) && m.type === "error")).toEqual(
    refused.map(() => ({ type: "error", message: "not_allowed" })),
  )
  // The touch of a refused batch is not applied either.
  expect(fake.inputs).toEqual([])
  viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "touch", phase: "began", x: 0.5, y: 0.5 }] }))
  const http = await fetch(url(resource.id, "control", "input", "http"), {
    method: "POST",
    body: JSON.stringify({ events: [{ type: "navigate", action: "url", url: "https://example.com" }] }),
  })
  expect(http.status).toBe(409)
  expect(await http.json()).toEqual({ error: "not_allowed" })
  const deadline = Date.now() + 5_000
  while (fake.inputs.length < 1 && Date.now() < deadline) await Bun.sleep(10)
  expect(fake.inputs).toEqual([{ type: "touch", phase: "began", x: 0.5, y: 0.5 }])
  viewer.ws.close()
})

test("typed text never reaches a log, not even when it fails", async () => {
  const { broker, fake, file, events, url } = await serve()
  const resource = await broker.upsert(register)
  await broker.control(resource.id, "take")
  const lines: string[] = []
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" "))),
  )
  try {
    const viewer = socket(url(resource.id, "control"))
    await viewer.opened
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "senha-falsa-123" }] }))
    const deadline = Date.now() + 5_000
    while (fake.inputs.length < 1 && Date.now() < deadline) await Bun.sleep(10)
    fake.state.inputFails = true
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "text", text: "senha-falsa-456" }] }))
    expect(await viewer.next((message) => message.type === "error")).toEqual({ type: "error", message: "input_failed" })
    viewer.ws.close()
  } finally {
    spies.forEach((spy) => spy.mockRestore())
  }
  expect(fake.inputs).toEqual([{ type: "text", text: "senha-falsa-123" }])
  expect(lines.join("\n")).not.toContain("senha-falsa")
  expect(lines.some((line) => line.includes("input failed"))).toBe(true)
})

test("a login's result goes to the viewer in control alone; one that is not a line of text never reaches the page", async () => {
  const { broker, fake, url } = await serve()
  const resource = await broker.upsert(register)
  await broker.control(resource.id, "take")
  const watching = socket(url(resource.id, "view"))
  const controlling = socket(url(resource.id, "control"))
  await Promise.all([watching.opened, controlling.opened])
  const login = { type: "login", id: "1", target: "1", origin: "http://127.0.0.1:5191", username: "ana" } as const
  const send = (event: object) => controlling.ws.send(JSON.stringify({ type: "input", events: [event] }))
  for (const password of ["senha\n", "senha\t", "\u0000", ""]) send({ ...login, password })
  send({ ...login, password: "çenha falsa 1" })
  expect(await controlling.next((message) => message.type === "login")).toEqual({
    type: "login",
    id: "1",
    result: "filled",
  })
  const texts = (viewer: typeof watching, type: string) =>
    viewer.messages.filter((message) => !(message instanceof Uint8Array) && message.type === type)
  expect(texts(controlling, "error")).toEqual(Array(4).fill({ type: "error", message: "invalid message" }))
  expect(fake.inputs).toEqual([{ ...login, password: "çenha falsa 1" }])
  watching.ws.send(JSON.stringify({ type: "ping", t: 1 }))
  await watching.next((message) => message.type === "pong")
  expect(texts(watching, "login")).toEqual([])
  expect(JSON.stringify(controlling.messages)).not.toContain("falsa")
  // The socket may have dropped while it was typed: the next one in control hears it, a watching one does not.
  const back = socket(url(resource.id, "control"))
  const other = socket(url(resource.id, "view"))
  expect(await back.next((message) => message.type === "login")).toMatchObject({ id: "1", result: "filled" })
  await other.next((message) => message.type === "hello")
  expect(texts(other, "login")).toEqual([])
})

test("agents stay out of a tab given back, or whose handoff ended, until the secrets typed there are gone", async () => {
  const { broker, fake, events, url } = await serve()
  const resource = await broker.upsert(register)
  const hold = () => {
    const held = Promise.withResolvers<void>()
    fake.state.clearing = held.promise
    return held.resolve
  }
  const locked = () => broker.locks().map((lock) => lock.id)

  const returned = hold()
  await broker.control(resource.id, "take")
  events.length = 0
  const release = broker.control(resource.id, "release")
  await Bun.sleep(20)
  // Alexandre is out at once, the session is not told yet.
  expect((await broker.get(resource.id)).control).toBeUndefined()
  expect([locked(), events]).toEqual([[resource.id], []])
  returned()
  await release
  expect(locked()).toEqual([])
  expect(events.map((event) => event.type)).toEqual(["released", "changed"])

  // Given back while a login is still being typed: what it leaves in the page is cleared too, so that comes first.
  const typed = Promise.withResolvers<void>()
  fake.state.typing = typed.promise
  await broker.control(resource.id, "take")
  const viewer = socket(url(resource.id, "control"))
  await viewer.opened
  const login = { type: "login", id: "2", target: "1", origin: "http://127.0.0.1:5191", password: "falsa" }
  viewer.ws.send(JSON.stringify({ type: "input", events: [login] }))
  viewer.ws.send(JSON.stringify({ type: "ping", t: 1 }))
  await viewer.next((message) => message.type === "pong")
  fake.order.length = 0
  const late = broker.control(resource.id, "release")
  await Bun.sleep(20)
  expect([locked(), fake.order]).toEqual([[resource.id], []])
  typed.resolve()
  await late
  expect([locked(), fake.order]).toEqual([[], ["typed", "cleared"]])

  const ended = hold()
  await broker.control(resource.id, "take")
  const finish = broker.finish(resource.id, Resources.handoffEndReasons.completed)
  await Bun.sleep(20)
  expect([locked(), fake.forgotten]).toEqual([[resource.id], []])
  ended()
  await finish
  expect([locked(), fake.forgotten]).toEqual([[], [resource.id]])
})

test("ending a handoff ends its viewers with the reason, releases control quietly, keeps the resource and waits to announce", async () => {
  const { broker, fake, file, events, url } = await serve()
  const resource = await broker.upsert(register)
  await broker.control(resource.id, "take")
  events.length = 0
  const watching = socket(url(resource.id, "view"))
  const controlling = socket(url(resource.id, "control"))
  await Promise.all([watching.opened, controlling.opened])
  await watching.next((message) => message.type === "hello")
  await controlling.next((message) => message.type === "hello")

  await broker.finish(resource.id, Resources.handoffEndReasons.completed)
  for (const viewer of [watching, controlling]) {
    expect(await viewer.next((message) => message.type === "end")).toEqual({
      type: "end",
      reason: "handoff_completed",
      kept: true,
    })
    await viewer.closed
  }
  // No hand-back notice for the agent, and no resources event until the plugin announces the handoff's end first.
  expect(events).toEqual([])
  // The connection with the handoff's locks goes; the resource stays, as the browse session's, without the handoff,
  // its locks, its message as purpose and Alexandre's control.
  expect(fake.forgotten).toEqual([resource.id])
  const kept = await broker.get(resource.id)
  expect(kept).toMatchObject({
    id: resource.id,
    capabilities: Resources.browseCapabilities,
    machine: machineID(platform),
  })
  expect(kept.handoff).toBeUndefined()
  expect(kept.purpose).toBeUndefined()
  expect(kept.control).toBeUndefined()
  expect((await broker.ticket(resource.id, "view")).ticket).toBeTruthy()
  await broker.announce([resource.id])
  expect(events).toEqual([{ type: "changed", ids: [resource.id] }])
  // Ending it again finds no handoff.
  await expect(broker.finish(resource.id, "handoff_failed")).rejects.toMatchObject({ reason: "not_found" })
})

/** rev. 2026-11-09: a browse session's resource while agents use it, with or without a handoff on it. */
const used = {
  kind: "chrome" as const,
  meta: { kind: "chrome" as const, cdp: "http://127.0.0.1:19988", browse: "login" },
  owner: { sessionID: "ses_child", rootSessionID: "ses_root", agent: "build" },
  used: true,
  activity: { call: "call_1", command: "browse navigate", running: true },
}

test("a browse session in use is a resource: free to navigate, controlled like any other", async () => {
  const { broker, fake, file, events, url } = await serve()
  const resource = await broker.upsert(used)
  expect(resource).toMatchObject({
    id: "chrome:browse:login",
    label: "Navegador · login",
    state: "agent",
    owner: used.owner,
    capabilities: Resources.browseCapabilities,
    machine: machineID(platform),
    activity: [{ command: "browse navigate", running: true, sessionID: "ses_child", agent: "build" }],
  })
  expect(resource.handoff).toBeUndefined()
  expect(Schema.decodeUnknownSync(Resources.Resource)(resource)).toBeDefined()
  // An agent's use never picks the tab (the probe does), so it cannot move a viewer off a handoff's tab.
  expect(resource.meta).not.toHaveProperty("targetID")
  // Alexandre takes control: he may navigate and switch tabs, which the capabilities allow.
  await broker.control(resource.id, "take")
  expect(broker.locks().map((item) => item.meta)).toEqual([{ ...used.meta }])
  const viewer = socket(url(resource.id, "control"))
  await viewer.opened
  viewer.ws.send(
    JSON.stringify({ type: "input", events: [{ type: "navigate", action: "url", url: "https://x.example" }] }),
  )
  const deadline = Date.now() + 5_000
  while (fake.inputs.length < 1 && Date.now() < deadline) await Bun.sleep(10)
  expect(fake.inputs).toEqual([{ type: "navigate", action: "url", url: "https://x.example" }])
  viewer.ws.close()
})

test("a handoff on a browse session's resource locks it in place and, when it ends, leaves it as it was", async () => {
  const { broker, fake, file, events, url } = await serve()
  await broker.upsert({ ...used, purpose: "Comprar o tênis" })
  const viewer = socket(url("chrome:browse:login", "view"))
  await viewer.opened
  await viewer.next((message) => message.type === "hello")
  // The handoff starts on the same resource: its tab, its locks and message, and the stream follows without ending.
  const waiting = await broker.upsert(register)
  expect(waiting).toMatchObject({
    id: "chrome:browse:login",
    purpose: "Entre com a senha",
    capabilities: Resources.handoffCapabilities,
    meta: { targetID: "1" },
    handoff: { id: "brw_1" },
  })
  expect(fake.updated.at(-1)).toMatchObject({ handoff: { id: "brw_1" }, capabilities: Resources.handoffCapabilities })
  expect(viewer.messages.some((message) => !(message instanceof Uint8Array) && message.type === "end")).toBe(false)
  // An agent's call meanwhile, on another of its tabs, keeps the handoff, its locks and its tab.
  const tabbed = { ...used, meta: { ...used.meta, targetID: "9" } }
  expect(await broker.upsert({ ...tabbed, activity: { ...used.activity, call: "call_2" } })).toMatchObject({
    handoff: { id: "brw_1" },
    capabilities: Resources.handoffCapabilities,
    meta: { targetID: "1" },
  })
  await broker.finish("chrome:browse:login", Resources.handoffEndReasons.completed)
  expect(await viewer.next((message) => message.type === "end")).toEqual({
    type: "end",
    reason: "handoff_completed",
    kept: true,
  })
  const after = await broker.get("chrome:browse:login")
  expect(after).toMatchObject({ purpose: "Comprar o tênis", capabilities: Resources.browseCapabilities })
  expect(after.handoff).toBeUndefined()
  // Without a handoff the agent's call takes the resource to the tab it works in, and a live viewer follows.
  const again = socket(url("chrome:browse:login", "view"))
  await again.opened
  await again.next((message) => message.type === "hello")
  expect(await broker.upsert({ ...tabbed, activity: { ...used.activity, call: "call_3" } })).toMatchObject({
    meta: { targetID: "9" },
  })
  expect(fake.updated.at(-1)).toMatchObject({ meta: { targetID: "9" } })
  again.ws.close()
})

test("a browse session's resource goes as soon as the relay no longer lists the session", async () => {
  const { broker, fake, file, events, url } = await serve()
  await broker.upsert(used)
  await broker.upsert({ ...used, meta: { ...used.meta, browse: "outra" } })
  events.length = 0
  fake.state.gone.add("login")
  await broker.probe()
  expect(broker.list().map((item) => item.id)).toEqual(["chrome:browse:outra"])
  expect(fake.forgotten).toEqual(["chrome:browse:login"])
  expect(events).toEqual([{ type: "changed", ids: ["chrome:browse:login"] }])
})

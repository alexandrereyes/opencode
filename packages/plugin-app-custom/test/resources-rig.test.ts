import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { appendFileSync, readFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { makeRigAdapter, viewSettings } from "../src/resources/adapters/rig-view"
import { createBroker, type BrokerEvent, type ResourceBroker } from "../src/resources/broker"
import { directSettings, type RemoteControl } from "../src/resources/hub/remote"
import { registerResources } from "../src/resources/index"
import { ResourceProtocol } from "../src/resources/protocol"
import { project, rigEnabled, rigSettings, rigSource, type RigDevice, type RigSource } from "../src/resources/rig"
import { Resources } from "../src/resources/rpc"

/** The rig's devices as resources (`docs/resources.md`, "Rig"), over its published status and a fake `rig view`. */

const saved = { view: { ...viewSettings }, rig: { ...rigSettings }, direct: { ...directSettings } }
const stops: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop()
  Object.assign(viewSettings, saved.view)
  Object.assign(rigSettings, saved.rig)
  Object.assign(directSettings, saved.direct)
})

async function until(condition: () => boolean, what = "condition") {
  const deadline = Date.now() + 8_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

const mac = "11111111-aaaa-4aaa-8aaa-111111111111"
const linux = "22222222-bbbb-4bbb-8bbb-222222222222"
const udid = "4D3C2B1A-0000-4000-8000-000000000001"
const allocation = {
  ios: {
    id: "r-ios",
    maquina: "mac",
    nome: "rig-i1",
    plataforma: "ios",
    estado: "pronto",
    modo: "manual",
    sessao: "ses_mac",
    instancia: mac,
    udid,
  },
  android: {
    id: "r-and",
    maquina: "ms-01",
    nome: "rig-a1",
    plataforma: "android",
    estado: "pronto",
    modo: "manual",
    sessao: "ses_sub",
    instancia: linux,
    serial: "emulator-5554",
    console: 5554,
  },
  batch: {
    id: "l-9",
    maquina: "ms-03",
    nome: "rig-a2",
    plataforma: "android",
    estado: "pronto",
    modo: "test",
    sessao: "ses_root",
    instancia: linux,
    serial: "emulator-5556",
  },
}
const status = (alocacoes: readonly unknown[], agora = Date.now()) => ({
  versao: 1,
  agora,
  maquinas: [
    { nome: "mac", ok: true, cargas: 1 },
    { nome: "ms-01", ok: true },
    { nome: "ms-02", ok: false },
    { nome: "ms-03", ok: true },
  ],
  alocacoes,
})
const devices = (...alocacoes: readonly unknown[]) => project(status(alocacoes), Date.now())

test("each allocation of a machine that answers is a resource, whoever asked for it and whatever runs it", () => {
  const [ios, android, batch] = devices(allocation.ios, allocation.android, allocation.batch)
  expect(ios).toEqual({
    id: "rig:r-ios",
    kind: "ios-simulator",
    name: "rig-i1",
    node: "mac",
    owner: { sessionID: "ses_mac", rootSessionID: "ses_mac", instanceID: mac, source: "rig" },
    meta: { kind: "ios-simulator", udid, name: "rig-i1", machine: "mac" },
    capabilities: { control: true },
    rig: { state: "live", live: { stream: true, input: true } },
  })
  expect(android).toMatchObject({
    id: "rig:r-and",
    kind: "android-emulator",
    node: "ms-01",
    meta: { kind: "android-emulator", avd: "rig-a1", serial: "emulator-5554", consolePort: 5554, machine: "ms-01" },
  })
  // A batch is only watched.
  expect(batch).toMatchObject({
    node: "ms-03",
    capabilities: { control: false },
    rig: { state: "agent", live: { stream: true, input: false } },
  })
})

test.each([
  ["being shut down", { estado: "desligando" }, 0],
  ["a physical phone", { celular: true }, 0],
  ["on a machine that does not answer", { maquina: "ms-02" }, 0],
  ["on a machine the rig does not list", { maquina: "outra" }, 0],
  ["of a kind this version does not know", { plataforma: "watch" }, 0],
  ["without a session", { sessao: null, instancia: null, console: null }, 1],
] as const)("a device %s: listed %#", (_case, change, count) => {
  const found = devices({ ...allocation.android, ...change }, allocation.ios)
  // Whatever becomes of it, the others stay.
  expect(found).toHaveLength(count + 1)
  if (count) expect(found[0]).not.toHaveProperty("owner")
})

test("a device that boots shows without a screen; one in use by a batch shows as used; a stale status shows none", () => {
  expect(devices({ ...allocation.ios, estado: "ligando" })[0]?.rig).toEqual({
    state: "live",
    live: { stream: false, input: false },
  })
  expect(devices({ ...allocation.ios, estado: "ocupado" })[0]?.rig?.state).toBe("agent")
  expect(project(status([allocation.ios], Date.now() - rigSettings.freshMs), Date.now())).toEqual([])
  expect(project({ versao: 1, agora: Date.now(), maquinas: [], reservas: [] }, Date.now())).toEqual([])
})

test.each([
  [{}, false],
  [{ OPENCODE_HUB: "1" }, true],
  [{ OPENCODE_RESOURCES_RIG: "1" }, true],
  [{ OPENCODE_HUB: "1", OPENCODE_RESOURCES_RIG: "0" }, false],
] as const)("with %p the server shows the rig's devices: %p", (env, enabled) => {
  expect(rigEnabled(env)).toBe(enabled)
})

test("the status file is followed as the rig replaces it, from before it exists; without the rig there is nothing", async () => {
  rigSettings.pollMs = 20
  const home = await temporary()
  await fs.symlink(process.execPath, path.join(home, "rig"))
  const seen: string[][] = []
  const watch = (env: Record<string, string>) =>
    stops.push(rigSource(env).watch((list) => seen.push(list.map((item) => item.id))))
  watch({ RIG_HOME: path.join(home, "state"), PATH: home })
  await until(() => seen.length > 0)
  expect(seen.at(-1)).toEqual([])
  const write = async (...items: unknown[]) => {
    await Bun.write(path.join(home, "state/next"), JSON.stringify(status(items)))
    await fs.rename(path.join(home, "state/next"), path.join(home, "state/status.json"))
  }
  await write(allocation.ios)
  await until(() => seen.at(-1)?.join() === "rig:r-ios")
  await write(allocation.ios, allocation.batch)
  await until(() => seen.at(-1)?.length === 2)
  stops.pop()!()
  seen.length = 0
  watch({ RIG_HOME: path.join(home, "state"), PATH: "/nonexistent" })
  await until(() => seen.length > 0)
  expect(seen.at(-1)).toEqual([])
})

async function temporary() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "resources-rig-"))
  stops.push(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

/** The broker over a list of devices the test sets, with the fake `rig view`; `control`: as the direct path to them. */
async function serve(list: RigDevice[], control?: RemoteControl) {
  const directory = await temporary()
  const log = path.join(directory, "log")
  await Bun.write(log, "")
  process.env.FAKE_RIG_LOG = log
  const beBun = process.env.BUN_BE_BUN
  process.env.BUN_BE_BUN = "1"
  stops.push(() => {
    delete process.env.FAKE_RIG_LOG
    if (beBun === undefined) delete process.env.BUN_BE_BUN
    else process.env.BUN_BE_BUN = beBun
  })
  let publish: (list: readonly RigDevice[]) => void = () => {}
  const source: RigSource = {
    watch: (listener) => {
      publish = listener
      listener(list)
      return () => {}
    },
  }
  const adapter = makeRigAdapter({ command: () => path.join(import.meta.dir, "fixture/fake-rig.ts") })
  const broker = createBroker({
    browse: noBrowser,
    ...(control ? { direct: { source, adapter, control } } : { rig: { source, adapter } }),
    machine: async () => undefined,
  })
  stops.push(() => {
    broker.close()
    adapter.close()
  })
  await broker.start({ port: 0 })
  type Line = { start?: string; pid?: number; type?: string; n?: number; value?: string; maxWidth?: number }
  const lines = () =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .flatMap((line) => (line ? [JSON.parse(line) as Line] : []))
  return {
    broker,
    publish: (next: readonly RigDevice[]) => publish(next),
    lines,
    starts: () => lines().filter((line) => line.start !== undefined),
    draw: (...frames: number[]) => appendFileSync(`${log}.frames`, frames.map((frame) => `${frame}\n`).join("")),
  }
}

const noBrowser = {
  probe: async () => new Map(),
  snapshot: async () => ({ mime: "image/jpeg" as const, data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }),
  stream: async () => {},
  input: async () => {},
}

function viewer(broker: ResourceBroker, id: string, capability: "view" | "control" = "view") {
  return connect(broker.ticket(id, capability))
}

function connect(ticket: Resources.Ticket, query = "") {
  const ws = new WebSocket(
    `ws://127.0.0.1:${ticket.loopbackPort}${ticket.path}/stream?ticket=${encodeURIComponent(ticket.ticket)}${query}`,
  )
  ws.binaryType = "arraybuffer"
  const frames: number[] = []
  const captured: number[] = []
  const texts: ResourceProtocol.ServerMessage[] = []
  ws.onmessage = (event) => {
    if (typeof event.data === "string") return void texts.push(JSON.parse(event.data))
    const frame = ResourceProtocol.decodeFrame(new Uint8Array(event.data))!
    frames.push(new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0))
    captured.push(frame.capturedAt)
  }
  const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve()))
  const send = (message: ResourceProtocol.ClientMessage) => ws.send(JSON.stringify(message))
  stops.push(() => ws.close())
  return { ws, frames, captured, texts, closed, send, opened: new Promise((resolve) => (ws.onopen = resolve)) }
}

test("viewers, snapshots and input share one rig view; frames go to all at the pace of who takes them", async () => {
  const { broker, starts, lines, draw } = await serve(devices(allocation.ios))
  const id = "rig:r-ios"
  expect(broker.ticket(id, "view").path).toBe("/resources/rig%3Ar-ios")
  // Nothing runs until someone looks.
  expect(starts()).toEqual([])
  expect(await broker.snapshot(id, 240)).toMatchObject({ mime: "image/jpeg", width: 1, height: 1 })
  expect(lines().find((line) => line.type === "snapshot")?.maxWidth).toBe(240)

  const slow = viewer(broker, id)
  await slow.opened
  slow.send({ type: "ack", n: 0 })
  await until(() => slow.texts.some((text) => text.type === "meta"))
  expect(slow.texts).toContainEqual({ type: "hello", format: "jpeg", width: 390, height: 844 })
  expect(slow.texts).toContainEqual({ type: "meta", value: { rotation: 90 } })
  draw(1, 2, 3, 4, 5, 6, 7, 8)
  // Three on the way to a viewer that acknowledges nothing, and the capture itself waits behind it.
  await until(() => slow.frames.length === 3)
  await Bun.sleep(50)
  expect(slow.frames).toEqual([1, 2, 3])
  expect(slow.captured).toEqual([1_000, 1_001, 1_002])
  expect(lines().findLast((line) => line.type === "ack")?.n).toBeLessThan(8)
  // One that takes them all lets the capture go on, for both.
  const fast = viewer(broker, id)
  await fast.opened
  await until(() => fast.frames.at(-1) === 8, "the last frame")
  slow.send({ type: "ack", n: 3 })
  await until(() => slow.frames.at(-1) === 8, "the newest frame")

  // The stream follows its most demanding viewer.
  slow.send({ type: "profile", value: "economy" })
  await Bun.sleep(30)
  expect(lines().some((line) => line.type === "profile")).toBe(false)
  fast.send({ type: "profile", value: "economy" })
  await until(() => lines().some((line) => line.type === "profile" && line.value === "economy"))
  expect(starts()).toEqual([{ start: "r-ios", pid: expect.any(Number) }])
})

test("a device nobody watches keeps its process and pauses it, comes back at once, and lets go after the linger", async () => {
  viewSettings.lingerMs = 400
  const { broker, starts, lines, draw } = await serve(devices(allocation.ios))
  const first = viewer(broker, "rig:r-ios")
  await first.opened
  draw(1)
  await until(() => first.frames.length === 1)
  first.ws.close()
  await first.closed
  await Bun.sleep(30)
  draw(2, 3, 4, 5, 6, 7, 8, 9)
  await Bun.sleep(100)
  // Nobody takes frames: at most the ones on the way were captured.
  expect(lines().findLast((line) => line.type === "ack")?.n).toBeLessThanOrEqual(2)
  const again = viewer(broker, "rig:r-ios")
  await until(() => again.frames.at(-1) === 9, "the stream to go on")
  expect(starts()).toHaveLength(1)
  again.ws.close()
  await again.closed
  await until(() => lines().some((line) => line.type === "stop"), "the process to be let go")
  expect(lines().filter((line) => line.type === "start")).toHaveLength(1)
  // The next look starts another.
  await broker.snapshot("rig:r-ios")
  expect(starts()).toHaveLength(2)
})

test("a still screen comes back on a process that snapshots kept warm after its stream ended", async () => {
  viewSettings.lingerMs = 100
  const { broker, starts, draw } = await serve(devices(allocation.ios))
  const first = viewer(broker, "rig:r-ios")
  await first.opened
  draw(1)
  await until(() => first.frames.length === 1)
  first.ws.close()
  await first.closed
  // Snapshots go on past the stream's linger; the process never says hello nor draws again.
  viewSettings.lingerMs = 5_000
  await until(() => broker.streams()[0]?.viewers.length === 0)
  await broker.snapshot("rig:r-ios", 200)
  await until(() => broker.streams().length === 0, "the stream to end")
  const again = viewer(broker, "rig:r-ios")
  await until(() => again.frames.length === 1, "the still screen")
  expect(again.frames).toEqual([1])
  expect(again.texts).toContainEqual({ type: "hello", format: "jpeg", width: 390, height: 844 })
  expect(starts()).toHaveLength(1)
})

test("Alexandre controls a reserved device; what he types never reaches a log; a batch's device he only watches", async () => {
  const { broker, lines } = await serve(devices(allocation.ios, allocation.batch))
  await expect(broker.control("rig:l-9", "take")).rejects.toMatchObject({ reason: "unsupported" })
  expect(broker.locks()).toEqual([])

  const taken = await broker.control("rig:r-ios", "take")
  expect(taken.resource).toMatchObject({ state: "user", control: { holder: "user" } })
  const log: string[] = []
  const spy = spyOn(console, "error").mockImplementation((...args) => void log.push(args.map(String).join(" ")))
  stops.push(() => spy.mockRestore())
  const control = viewer(broker, "rig:r-ios", "control")
  await control.opened
  const tap = { type: "touch", phase: "began", x: 0.5, y: 0.5 } as const
  control.send({ type: "input", events: [tap, { type: "text", text: "falha" }, { type: "key", key: "Enter" }] })
  await until(() => lines().filter((line) => line.type === "input").length === 3)
  expect(lines().filter((line) => line.type === "input")).toMatchObject([
    { event: tap },
    { event: { type: "text", text: "falha" } },
    { event: { type: "key", key: "Enter" } },
  ])
  await until(() => control.texts.some((text) => text.type === "error"))
  expect(control.texts).toContainEqual({ type: "error", message: "input_failed" })
  // A device far away gets the next input before it has answered the one before.
  control.send({
    type: "input",
    events: [
      { type: "text", text: "longe" },
      { type: "key", key: "Tab" },
    ],
  })
  await until(() => lines().filter((line) => line.type === "input").length === 5, "the input sent without waiting")
  expect(log).not.toEqual([])
  expect(log.join()).not.toContain("falha")
})

test("a device the rig took back ends for its viewers, its control and its process at once", async () => {
  const { broker, publish, starts } = await serve(devices(allocation.ios, allocation.android))
  await broker.control("rig:r-ios", "take")
  const watching = viewer(broker, "rig:r-ios")
  await watching.opened
  await until(() => watching.texts.some((text) => text.type === "hello"))
  const events: BrokerEvent[] = []
  broker.listen((event) => events.push(event))
  events.length = 0
  const pid = starts()[0]!.pid!
  publish(devices(allocation.android))
  await watching.closed
  expect(watching.texts.at(-1)).toEqual({ type: "end", reason: "ended" })
  expect(events).toEqual([{ type: "changed", ids: ["rig:r-ios"] }])
  expect(broker.list().map((item) => item.id)).toEqual(["rig:r-and"])
  expect(broker.locks()).toEqual([])
  await until(() => !alive(pid), "the process to end")
  // The same devices again are no change; another state is.
  publish(devices(allocation.android))
  expect(events).toHaveLength(1)
  publish(devices({ ...allocation.android, estado: "ocupado" }))
  expect(events).toHaveLength(2)
  expect(broker.get("rig:r-and").state).toBe("agent")
})

test("a rig view that fails says why to who waits, and a booting device has no screen yet", async () => {
  const { broker } = await serve(
    devices({ ...allocation.ios, id: "a-broken" }, { ...allocation.android, estado: "ligando" }),
  )
  await expect(broker.snapshot("rig:a-broken")).rejects.toThrow("aparelho fora do ar")
  const watching = viewer(broker, "rig:a-broken")
  await watching.closed
  expect(watching.texts.at(-1)).toEqual({ type: "error", message: "aparelho fora do ar" })
  await expect(broker.snapshot("rig:r-and")).rejects.toMatchObject({ reason: "gone" })
})

test("the direct path shows only this machine's devices, to who has them from the hub, and controls them only while the hub says so", async () => {
  Object.assign(directSettings, { checkMs: 20, renewMs: 0 })
  const all = status([allocation.ios, allocation.android])
  expect(project({ ...all, aqui: { nome: "mac" } }, Date.now(), true).map((item) => item.id)).toEqual(["rig:r-ios"])
  expect(project(all, Date.now(), true)).toEqual([])

  const hub = { since: undefined as number | undefined, renewed: 0, fails: false }
  const ask = async () => {
    if (hub.fails) throw new Error("unreachable")
    return hub.since
  }
  const { broker, lines, draw } = await serve(devices(allocation.ios), {
    since: ask,
    renew: () => {
      hub.renewed++
      return ask()
    },
  })
  const events: BrokerEvent[] = []
  broker.listen((event) => events.push(event))
  const id = "rig:r-ios"
  const { call, list } = await plugin(broker)
  expect(await list()).toEqual([])
  for (const method of ["get", "ticket", "snapshot", "dismiss"])
    expect(await call(method, { id })).toMatchObject({ error: { reason: "not_found" } })
  expect(await call("control", { id, action: "take" })).toMatchObject({ error: { reason: "not_found" } })
  const direct = async (action: string) => (await call("direct", { id, action })) as { ticket?: Resources.Ticket }

  const watching = connect((await direct("view")).ticket!)
  await watching.opened
  draw(1)
  await until(() => watching.frames.length === 1)
  expect(await direct("take")).toMatchObject({ error: { reason: "failed" } })

  hub.since = 1_000
  watching.send({ type: "auth", ticket: (await direct("take")).ticket!.ticket })
  const state = () => watching.texts.findLast((text) => text.type === "control")
  await until(() => state()?.mine === true)
  const inputs = () => lines().filter((line) => line.type === "input")
  const key = { type: "input", events: [{ type: "key", key: "a" }] } as const
  const before = hub.renewed
  watching.send(key)
  await until(() => inputs().length === 1)
  // Using it here keeps the hub's control from expiring there.
  expect(hub.renewed).toBeGreaterThan(before)
  expect(broker.locks()).toEqual([])

  // Given back and taken again at the hub, from elsewhere: no longer this viewer's.
  hub.since = 2_000
  await until(() => state()?.holder === null, "the control to end here too")
  watching.send(key)
  await until(() => watching.texts.some((text) => text.type === "error" && text.message === "not_in_control"))
  expect(inputs()).toHaveLength(1)

  // It ends here by itself before the hub's would, should the hub stop answering.
  const taken = Date.now()
  watching.send({ type: "auth", ticket: (await direct("take")).ticket!.ticket })
  await until(() => state()?.mine === true)
  hub.fails = true
  expect(state()?.expiresAt).toBeLessThan(taken + Resources.limits.controlIdleMs - directSettings.marginMs + 1_000)
  expect(await direct("release")).toEqual({})
  await until(() => state()?.holder === null)
  // Lists and notices are the hub's.
  expect(events).toEqual([])
})

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** `registerResources` over the broker, as the host calls it, on the server `linux` with two sessions of one family. */
async function plugin(broker: ResourceBroker) {
  type Hook = (event: Record<string, unknown>) => Effect.Effect<void, unknown>
  type Handler = (input: object, context: unknown) => Effect.Effect<unknown, unknown>
  const handlers: Record<string, Handler> = {}
  const before: Hook[] = []
  const shells: Hook[] = []
  const notices: { sessionID: string; text: string }[] = []
  const changes: unknown[] = []
  const known: Record<string, object> = {
    ses_root: { id: "ses_root", title: "Raiz", agent: "build" },
    ses_sub: { id: "ses_sub", title: "Sub", agent: "explore", parentID: "ses_root" },
    ses_sibling: { id: "ses_sibling", title: "Irmã", agent: "explore", parentID: "ses_root" },
    ses_other: { id: "ses_other", title: "Outra" },
  }
  const hook = (list: Hook[]) => (name: string, run: Hook) =>
    Effect.sync(() => void (name.endsWith("before") && list.push(run)))
  const ctx = {
    storage: { get: () => Effect.succeed(linux), update: () => Effect.die("not needed") },
    shell: { hook: hook(shells) },
    tool: { hook: hook(before) },
    session: {
      get: (input: { sessionID: string }) =>
        known[input.sessionID] ? Effect.succeed(known[input.sessionID]) : Effect.fail(new Error("not found")),
      synthetic: (input: { sessionID: string; text: string }) => Effect.sync(() => void notices.push(input)),
    },
    rpc: {
      register: (_definition: unknown, registered: typeof handlers) =>
        Effect.sync(() => {
          Object.assign(handlers, registered)
          return { events: { emit: (_name: string, event: unknown) => Effect.sync(() => void changes.push(event)) } }
        }),
    },
  } as never
  const scope = await Effect.runPromise(Scope.make())
  await Effect.runPromise(registerResources(ctx, broker).pipe(Scope.provide(scope)))
  stops.push(() => Effect.runPromise(Scope.close(scope, Exit.void)))
  const context = { error: (_type: string, message: string, data: { reason: string }) => ({ message, ...data }) }
  const call = (method: string, input: object) =>
    Effect.runPromise(handlers[method]!(input, context).pipe(Effect.catch((error) => Effect.succeed({ error }))))
  const list = async (sessionID?: string) => {
    const answer = await call("list", sessionID ? { sessionID } : {})
    return Schema.decodeUnknownSync(Schema.Struct({ resources: Schema.Array(Resources.Resource) }))(answer).resources
  }
  /** The refusal of a shell command, if any. */
  const shell = async (sessionID: string, command: string) => {
    for (const run of before) {
      const exit = await Effect.runPromiseExit(run({ tool: "shell", sessionID, id: "c", input: { command } }))
      if (Exit.isFailure(exit)) return JSON.stringify(exit.cause)
    }
    return undefined
  }
  return { call, list, shell, shells, notices, changes }
}

test("agents' shells carry this server's identity, for the rig to record, and nothing of Playwright's", async () => {
  const { broker } = await serve([])
  const { shells } = await plugin(broker)
  const env: Record<string, string> = {}
  for (const run of shells) await Effect.runPromise(run({ env }))
  expect(env).toEqual({ OPENCODE_INSTANCE_ID: linux })
})

test("devices are listed by the family of a session here, and as they came for another server's", async () => {
  const { broker } = await serve(
    devices(allocation.ios, allocation.android, { ...allocation.batch, instancia: undefined }),
  )
  const { list, call } = await plugin(broker)
  const owners = Object.fromEntries((await list()).map((item) => [item.id, item.owner]))
  expect(owners).toEqual({
    "rig:r-ios": { sessionID: "ses_mac", rootSessionID: "ses_mac", instanceID: mac, source: "rig" },
    "rig:r-and": {
      sessionID: "ses_sub",
      rootSessionID: "ses_root",
      instanceID: linux,
      source: "rig",
      agent: "explore",
      title: "Sub",
      rootTitle: "Raiz",
    },
    "rig:l-9": {
      sessionID: "ses_root",
      rootSessionID: "ses_root",
      source: "rig",
      agent: "build",
      title: "Raiz",
      rootTitle: "Raiz",
    },
  })
  expect((await list("ses_root")).map((item) => item.id).toSorted()).toEqual(["rig:l-9", "rig:r-and"])
  // What the rig owns is not the app's to stop or hide; older clients still get an answer.
  for (const method of ["stop", "dismiss", "focus"])
    expect(await call(method, { id: "rig:r-and" })).toMatchObject({ error: { reason: "unsupported" } })
  expect(await call("control", { id: "rig:l-9", action: "take" })).toMatchObject({ error: { reason: "unsupported" } })
  expect(await call("get", { id: "rig:nenhum" })).toMatchObject({ error: { reason: "not_found" } })
})

test("while Alexandre controls a device its session's shells wait, others' only when they name it, and that session hears", async () => {
  const { broker } = await serve(devices(allocation.ios, allocation.android))
  const { call, shell, notices, changes } = await plugin(broker)
  expect(await shell("ses_root", "adb devices")).toBeUndefined()
  const taken = (await call("control", { id: "rig:r-and", action: "take" })) as { ticket: Resources.Ticket }
  expect(taken.ticket.path).toBe("/resources/rig%3Ar-and")
  // The subagent that reserved it waits whatever it runs; its parent and siblings work on, on their own devices too.
  expect(await shell("ses_sub", "scripts/tela.sh")).toContain("Alexandre está usando o emulador Android rig-a1")
  for (const session of ["ses_root", "ses_sibling", "ses_other"]) {
    expect(await shell(session, "git status")).toBeUndefined()
    expect(await shell(session, "ssh rig@ms-03 adb -s emulator-5556 shell ls")).toBeUndefined()
    expect(await shell(session, "ssh rig@ms-01 adb -s emulator-5554 shell ls")).toContain("aguarde")
  }
  await call("control", { id: "rig:r-and", action: "release" })
  await until(() => notices.length === 1)
  expect(notices).toEqual([expect.objectContaining({ sessionID: "ses_sub", text: expect.stringContaining("rig-a1") })])
  expect(await shell("ses_sub", "scripts/tela.sh")).toBeUndefined()
  // Another server's session is that server's to tell.
  changes.length = 0
  await call("control", { id: "rig:r-ios", action: "take" })
  await call("control", { id: "rig:r-ios", action: "release" })
  await until(() => changes.length === 2)
  expect(notices).toHaveLength(1)
})

test("the browser and its handoffs need no rig: one that is gone or broken changes nothing for them", async () => {
  const broken: RigSource = { watch: () => () => {} }
  for (const rig of [
    undefined,
    { source: broken, adapter: makeRigAdapter({ command: () => undefined }) },
    { source: rigSource({ RIG_HOME: "/nonexistent/rig", PATH: "/nonexistent" }), adapter: noBrowser },
  ]) {
    const broker = createBroker({ browse: noBrowser, ...(rig ? { rig } : {}), machine: async () => undefined })
    stops.push(broker.close)
    await broker.start({ port: 0 })
    const { list, call, shell } = await plugin(broker)
    const meta = { kind: "chrome", browse: "mcp-1", targetID: "7" } as const
    const owner = { sessionID: "ses_sub", rootSessionID: "ses_root" }
    const handoff = { id: "brw_1", sessionID: "ses_sub", message: "Entre", since: 1 }
    const { id } = await broker.upsert({
      kind: "chrome",
      meta,
      owner,
      capabilities: Resources.handoffCapabilities,
      handoff,
    })
    expect(await list("ses_root")).toMatchObject([
      { id, handoff, capabilities: Resources.handoffCapabilities, owner: { rootTitle: "Raiz", source: "command" } },
    ])
    expect(await call("snapshot", { id })).toMatchObject({ mime: "image/jpeg" })
    // The Mac app takes `failed` as its cue to select the tab itself.
    expect(await call("focus", { id })).toMatchObject({ error: { reason: "failed" } })
    expect(await call("control", { id, action: "take" })).toMatchObject({ ticket: { path: expect.any(String) } })
    // A browser he holds never stops the session's other commands.
    expect(await shell("ses_root", "git status")).toBeUndefined()
    await broker.finish(id, Resources.handoffEndReasons.completed)
    expect(await list("ses_root")).toMatchObject([{ id, capabilities: Resources.browseCapabilities }])
    expect(broker.locks()).toEqual([])
  }
})

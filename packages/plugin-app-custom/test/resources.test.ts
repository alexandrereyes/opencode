import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { Adapter } from "../src/resources/adapters/types"
import { createBroker, type BrokerEvent, type Upsert } from "../src/resources/broker"
import { sign, verify } from "../src/resources/hub/ticket"
import { size } from "../src/resources/image"
import { blocking, browseRefusal, refusal, returned, type Lock } from "../src/resources/lock"
import { ResourceProtocol } from "../src/resources/protocol"
import { Resources } from "../src/resources/rpc"

const closers: (() => unknown)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

/** A picture `width` × `height`, as a browser would capture it. */
async function picture(width: number, height: number) {
  // A one-pixel PNG, scaled up.
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  )
  return new Uint8Array(await new Bun.Image(pixel).resize(width, height, { fit: "fill" }).jpeg({ quality: 70 }).bytes())
}

async function serve() {
  const clock = { value: 1_000_000 }
  const image = await picture(800, 400)
  const inputs: ResourceProtocol.Input[] = []
  const released: string[] = []
  const captures = { count: 0 }
  const adapter: Adapter = {
    snapshot: async () => {
      captures.count++
      return { mime: "image/jpeg", data: image, width: 800, height: 400 }
    },
    stream: async (_entry, sink, signal) => {
      sink.hello({ format: "jpeg", width: 800, height: 400 })
      sink.frame(image, { capturedAt: 1 })
      await new Promise((resolve) => signal.addEventListener("abort", resolve))
    },
    input: async (_entry, event) => void inputs.push(event),
    released: async (entry) => void released.push(entry.id),
  }
  const broker = createBroker({ browse: adapter, now: () => clock.value, machine: async () => undefined })
  closers.push(broker.close)
  await broker.start({ port: 0 })
  const events: BrokerEvent[] = []
  broker.listen((event) => events.push(event))
  const use = (extra: Partial<Upsert> = {}) =>
    broker.upsert({ kind: "chrome", meta: { kind: "chrome", browse: "a" }, owner, used: true, ...extra })
  const url = (id: string, capability: "view" | "control", action: string, scheme = "http") => {
    const ticket = broker.ticket(id, capability)
    return `${scheme}://127.0.0.1:${ticket.loopbackPort}${ticket.path}/${action}?ticket=${ticket.ticket}`
  }
  return { broker, clock, image, inputs, released, captures, events, use, url }
}

const idle: Adapter = {
  snapshot: () => Promise.reject(new Error("no screen")),
  stream: async () => {},
  input: async () => {},
}

const owner = { sessionID: "ses_child", rootSessionID: "ses_root", agent: "explore" }

function socket(url: string) {
  const ws = new WebSocket(url)
  ws.binaryType = "arraybuffer"
  const messages: (ResourceProtocol.ServerMessage | Uint8Array)[] = []
  ws.onmessage = (event) =>
    void messages.push(typeof event.data === "string" ? JSON.parse(event.data) : new Uint8Array(event.data))
  const next = async (predicate: (message: ResourceProtocol.ServerMessage | Uint8Array) => boolean) => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const found = messages.find(predicate)
      if (found) return found
      await Bun.sleep(5)
    }
    throw new Error("message not received")
  }
  const text = (type: string) => next((message) => !(message instanceof Uint8Array) && message.type === type)
  return { ws, messages, next, text, opened: new Promise((resolve) => (ws.onopen = resolve)) }
}

describe("resources contract", () => {
  test("publishes the custom.resources RPC and its limits", () => {
    expect(Resources.Definition.id).toBe("custom.resources")
    expect(Object.keys(Resources.Definition.methods)).toEqual([
      "list",
      "get",
      "snapshot",
      "ticket",
      "control",
      "direct",
      "focus",
      "stop",
      "dismiss",
    ])
    expect(Object.keys(Resources.Definition.events)).toEqual(["changed"])
    expect(Resources.limits.controlIdleMs).toBe(120_000)
  })

  test("frames carry version, keyframe flag and capture time", () => {
    const frame = ResourceProtocol.encodeFrame(new Uint8Array([7, 8]), 1234.5, true)
    expect(ResourceProtocol.decodeFrame(frame)).toEqual({
      keyframe: true,
      capturedAt: 1234.5,
      payload: new Uint8Array([7, 8]),
    })
    expect(ResourceProtocol.decodeFrame(new Uint8Array([2, 0]))).toBeUndefined()
  })
})

describe("tickets", () => {
  test("verify only the signed resource before expiry", () => {
    const ticket = sign("secret", { r: "chrome:a", c: "control", e: 2_000, l: "lock" })
    expect(verify("secret", ticket, "chrome:a", 1_000)).toEqual({ r: "chrome:a", c: "control", e: 2_000, l: "lock" })
    expect(verify("secret", ticket, "chrome:b", 1_000)).toBeUndefined()
    expect(verify("secret", ticket, "chrome:a", 3_000)).toBeUndefined()
    expect(verify("other", ticket, "chrome:a", 1_000)).toBeUndefined()
    const [payload, signature] = ticket.split(".")
    const forged = Buffer.from(JSON.stringify({ r: "chrome:a", c: "control", e: 9_999 })).toString("base64url")
    expect(verify("secret", `${forged}.${signature}`, "chrome:a", 1_000)).toBeUndefined()
    expect(verify("secret", `${payload}`, "chrome:a", 1_000)).toBeUndefined()
  })
})

describe("control lock", () => {
  const simulator: Lock = {
    id: "rig:a-1",
    kind: "ios-simulator",
    label: "rig-i1",
    meta: { kind: "ios-simulator", udid: "4D3C2B1A-0000-4000-8000-000000000001", name: "rig-i1", machine: "mac" },
    owner: { sessionID: "ses_sub", rootSessionID: "ses_root", source: "rig" },
    expiresAt: 0,
  }
  const emulator: Lock = {
    id: "rig:a-2",
    kind: "android-emulator",
    label: "rig-a1",
    meta: { kind: "android-emulator", serial: "emulator-5554", avd: "rig-a1", machine: "ms-01" },
    owner: { sessionID: "ses_other", rootSessionID: "ses_other", source: "rig" },
    expiresAt: 0,
  }

  test.each([
    // The session that has it: whatever the command says, since the device is reached through ssh, scripts or tools.
    ["git status", "ses_sub", simulator],
    // Any other, its parent included: only a command that names one of the devices.
    ["git status", "ses_root", undefined],
    ["agent-device open --name rig-i1", "ses_root", simulator],
    ["git status", "ses_x", undefined],
    ["xcrun simctl io 4d3c2b1a-0000-4000-8000-000000000001 screenshot a.png", "ses_x", simulator],
    ["agent-device open --name rig-i1", "ses_x", simulator],
    ["agent-device open --name rig-i10", "ses_x", undefined],
    ["ssh -T rig@ms-01 adb -s emulator-5554 shell ls", "ses_x", emulator],
    ["adb -s emulator-55540 shell ls", "ses_x", undefined],
  ] as const)("%s from %s", (command, session, lock) => {
    expect(blocking(command, [simulator, emulator], session)).toBe(lock)
  })

  test("a browse resource Alexandre controls: `browse` commands naming one of its tabs, its relay, never elsewhere", () => {
    const tab: Lock = {
      id: "chrome:browse:mcp-1a2b3c4d",
      kind: "chrome",
      label: "Navegador · loja.example",
      meta: { kind: "chrome", cdp: "http://127.0.0.1:19988", browse: "mcp-1a2b3c4d", targetID: "1836872126" },
      owner: { sessionID: "ses_root", rootSessionID: "ses_root" },
      expiresAt: 0,
      tabs: [{ tab: 1836872126 }, { tab: 1836872130, id: "work-mail" }],
    }
    expect(blocking("browse click --tab 1836872126 --x 10 --y 20", [tab])).toBe(tab)
    expect(blocking(`browse fill --json '{"tab":1836872130,"selector":"#q","value":"x"}'`, [tab])).toBe(tab)
    expect(blocking("browse --tab work-mail snapshot", [tab])).toBe(tab)
    expect(blocking("curl -s -X POST http://127.0.0.1:19988/tools/call", [tab])).toBe(tab)
    expect(blocking("browse click --tab 1836872127 --x 10 --y 20", [tab])).toBeUndefined()
    expect(blocking("browse --tab work-mail-2 snapshot", [tab])).toBeUndefined()
    expect(blocking("echo 1836872126 work-mail > /tmp/n", [tab])).toBeUndefined()
    // Another machine's browse is not this one, and the session's other commands go on.
    expect(blocking("ssh host browse click --tab 1836872126", [tab])).toBeUndefined()
    expect(blocking("git status", [tab], "ses_root")).toBeUndefined()
    expect(browseRefusal()).toContain("Não tente contornar a trava por outra aba, por outra sessão, pelo shell")
  })

  test("names the resource in refusals and hand-back notices", () => {
    expect(refusal(simulator)).toContain("Alexandre está usando o simulador iOS rig-i1; aguarde")
    expect(returned({ kind: "chrome", label: "localhost:5173/login", reason: "returned" })).toContain(
      "Alexandre interagiu com o navegador localhost:5173/login e devolveu o controle",
    )
    expect(returned({ kind: "chrome", label: "x", reason: "expired" })).toContain("2 minutos sem toque")
  })
})

describe("broker", () => {
  test("a use registers the resource, whose state follows time; snapshots need its ticket and shrink to maxWidth", async () => {
    const { broker, clock, captures, use, url } = await serve()
    const created = await use()
    expect(created).toMatchObject({ id: "chrome:browse:a", state: "agent", live: { stream: true, input: true } })
    clock.value += Resources.limits.agentRecentMs
    expect(broker.list()).toMatchObject([{ id: created.id, state: "live", owner }])
    clock.value += Resources.limits.liveRecentMs
    expect(broker.get(created.id).state).toBe("idle")

    const view = url(created.id, "view", "snapshot")
    expect((await fetch(view.replace(/ticket=.*/, "ticket=x"))).status).toBe(401)
    expect((await fetch(view.replace("browse%3Aa", "browse%3Ab"))).status).toBe(401)
    const small = await fetch(`${view}&maxWidth=200`)
    expect(small.headers.get("content-type")).toBe("image/jpeg")
    expect(size(new Uint8Array(await small.arrayBuffer()))).toEqual({ width: 200, height: 100 })
    const shot = await broker.snapshot(created.id, 200)
    expect(shot).toMatchObject({ mime: "image/jpeg", width: 200, height: 100 })
    // Lists ask for the same thumbnail again and again: one capture serves them for a moment.
    expect(captures.count).toBe(1)
    expect(await broker.snapshot(created.id)).toMatchObject({ width: 800, height: 400 })
    // A control ticket exists only while Alexandre controls it.
    expect(() => broker.ticket(created.id, "control")).toThrow()
    expect(() => broker.get("chrome:browse:z")).toThrow("not found")
  })

  test("streams to viewers, accepts input only under control and reports hand-back", async () => {
    const { broker, clock, image, inputs, released, events, use, url } = await serve()
    const resource = await use()
    const viewer = socket(url(resource.id, "view", "stream", "ws"))
    await viewer.opened
    expect(await viewer.text("control")).toMatchObject({ holder: null })
    expect(await viewer.text("hello")).toMatchObject({ format: "jpeg" })
    const frame = await viewer.next((message) => message instanceof Uint8Array)
    expect(ResourceProtocol.decodeFrame(frame as Uint8Array)).toEqual({ keyframe: true, capturedAt: 1, payload: image })
    viewer.ws.send(JSON.stringify({ type: "ping", t: 5 }))
    expect(await viewer.text("pong")).toMatchObject({ t: 5 })
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "touch", phase: "began", x: 0.5, y: 0.5 }] }))
    expect(await viewer.text("error")).toMatchObject({ message: "not_in_control" })

    const taken = await broker.control(resource.id, "take")
    expect(taken.resource).toMatchObject({
      state: "user",
      control: { holder: "user", expiresAt: clock.value + Resources.limits.controlIdleMs },
    })
    expect(broker.locks()).toMatchObject([{ id: resource.id, kind: "chrome", owner }])
    const control = socket(url(resource.id, "control", "stream", "ws"))
    await control.opened
    expect(await control.text("control")).toMatchObject({ holder: "user", mine: true })
    const sent = [
      { type: "touch", phase: "began", x: 0.25, y: 0.75 },
      { type: "text", text: "segredo" },
    ]
    control.ws.send(JSON.stringify({ type: "input", events: sent }))
    const deadline = Date.now() + 5_000
    while (inputs.length < 2 && Date.now() < deadline) await Bun.sleep(5)
    expect(inputs as unknown[]).toEqual(sent)

    // Two minutes after the last input, control returns and one hand-back event goes out.
    events.length = 0
    clock.value += Resources.limits.controlIdleMs
    await broker.expire()
    await viewer.next(
      (message) =>
        message === viewer.messages.filter((item) => !(item instanceof Uint8Array) && item.type === "control").at(2),
    )
    expect(events).toEqual([
      { type: "released", id: resource.id, kind: "chrome", label: resource.label, owner, reason: "expired" },
      { type: "changed", ids: [resource.id] },
    ])
    // The adapter hears that control ended, so it can undo viewer-only behavior.
    expect(released).toEqual([resource.id])
    viewer.ws.close()
    control.ws.close()
  })

  test("events wait for the first listener, then each goes to one only, and the next takes over when it leaves", async () => {
    const broker = createBroker({ browse: idle })
    broker.announce(["a"])
    broker.announce(["b", "a"])
    const seen: string[] = []
    const listen = (name: string) =>
      broker.listen((event) => event.type === "changed" && seen.push(`${name}:${event.ids.join()}`))
    const leave = listen("first")
    listen("second")
    broker.announce(["c"])
    leave()
    broker.announce(["d"])
    expect(seen).toEqual(["first:a,b", "first:c", "second:d"])
  })

  test("a taken port never leaves the resources unserved: another serves, and the proxy's is taken once it is free", async () => {
    const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") })
    closers.push(() => holder.stop(true))
    const log = spyOn(console, "error").mockImplementation(() => undefined)
    closers.push(() => log.mockRestore())
    const broker = createBroker({ browse: idle, portRetryMs: 10 })
    closers.push(broker.close)
    await broker.start({ port: holder.port!, insist: true })
    expect(broker.port()).toBeGreaterThan(0)
    expect(broker.port()).not.toBe(holder.port!)
    expect((await fetch(`http://127.0.0.1:${broker.port()}/resources/x/snapshot`)).status).toBe(401)
    const port = holder.port!
    await holder.stop(true)
    const deadline = Date.now() + 5_000
    while (broker.port() !== port && Date.now() < deadline) await Bun.sleep(5)
    expect((await fetch(`http://127.0.0.1:${port}/resources/x/snapshot`)).status).toBe(401)
  })
})

describe("activity", () => {
  test("a call keeps its resource in use from its start until it ends, or until nothing was heard for long", async () => {
    const { broker, clock, use } = await serve()
    const command = `TOKEN=secret   browse   navigate\n  ${"z".repeat(300)}`
    const started = await use({ activity: { call: "call_1", command, running: true } })
    expect(started).toMatchObject({
      state: "agent",
      activity: [{ at: 1_000_000, sessionID: "ses_child", agent: "explore", running: true }],
    })
    // Leading assignments (often tokens) and long tails stay out.
    expect(started.activity![0]!.command).toStartWith("browse navigate zzz")
    expect(started.activity![0]!.command).toHaveLength(Resources.limits.activityCommandLength)
    // A long call stays `agent` past the 90 s that a finished one gets; those count from its end.
    clock.value += Resources.limits.agentRecentMs * 3
    expect(broker.get(started.id).state).toBe("agent")
    await use({ activity: { call: "call_1", command, running: false } })
    expect(broker.get(started.id).activity).toEqual([expect.not.objectContaining({ running: true })])
    clock.value += Resources.limits.agentRecentMs
    expect(broker.get(started.id).state).toBe("live")
    await use({ activity: { call: "call_2", command: "browse wait_for", running: true } })
    clock.value += Resources.limits.activityOpenMs
    expect(broker.get(started.id).state).toBe("idle")
  })

  test("keeps the latest calls, newest first, one per call", async () => {
    const { broker, clock, use } = await serve()
    for (const index of [1, 2, 3, 4, 5, 6, 7]) {
      clock.value += 1_000
      await use({ activity: { call: `call_${index}`, command: `step ${index}`, running: index === 7 } })
    }
    await use({ activity: { call: "call_6", command: "step 6", running: false } })
    const listed = broker.get("chrome:browse:a").activity
    expect(listed?.map((item) => item.command)).toEqual(["step 7", "step 6", "step 5", "step 4", "step 3"])
    expect(listed?.map((item) => item.running ?? false)).toEqual([true, false, false, false, false])
  })
})

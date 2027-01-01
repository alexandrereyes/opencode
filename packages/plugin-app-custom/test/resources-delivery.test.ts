import { afterEach, describe, expect, test } from "bun:test"
import type { Adapter, StreamSink } from "../src/resources/adapters/types"
import { createBroker } from "../src/resources/broker"
import { makeInputQueue } from "../src/resources/hub/input-queue"
import { ResourceProtocol } from "../src/resources/protocol"

const closers: (() => unknown)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

/** A broker whose adapter hands its sink to the test, so the test decides when frames appear. */
async function serve() {
  const sinks: StreamSink[] = []
  const started = { count: 0 }
  const inputs: ResourceProtocol.Input[] = []
  const gate = { open: Promise.resolve() }
  const clock = { now: 1_000 }
  const adapter: Adapter = {
    snapshot: async () => ({ mime: "image/jpeg", data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }),
    stream: async (_entry, sink, signal) => {
      started.count++
      sinks.push(sink)
      sink.hello({ format: "jpeg", width: 2, height: 2 })
      await new Promise((resolve) => signal.addEventListener("abort", resolve))
    },
    input: async (_entry, event) => {
      await gate.open
      inputs.push(event)
    },
  }
  const broker = createBroker({ browse: adapter, machine: async () => undefined, now: () => clock.now })
  closers.push(broker.close)
  await broker.start({ port: 0 })
  const resource = await broker.upsert({ kind: "chrome", meta: { kind: "chrome", browse: "entrega" } })
  const url = (capability: "view" | "control", action = "stream", scheme = "ws") => {
    const ticket = broker.ticket(resource.id, capability)
    return `${scheme}://127.0.0.1:${ticket.loopbackPort}${ticket.path}/${action}?ticket=${ticket.ticket}`
  }
  return { broker, resource, sinks, started, inputs, gate, clock, url }
}

/** A JPEG-shaped payload whose first bytes number it, `size` bytes long. */
function payload(index: number, size = 1_000) {
  const data = new Uint8Array(size)
  new DataView(data.buffer).setUint32(0, index)
  return data
}
const number = (frame: Uint8Array) =>
  new DataView(frame.buffer, frame.byteOffset).getUint32(ResourceProtocol.frameHeaderBytes)

function client(url: string, options: { acknowledge?: boolean } = {}) {
  const ws = new WebSocket(url)
  ws.binaryType = "arraybuffer"
  const frames: Uint8Array[] = []
  const texts: { type: string; [key: string]: unknown }[] = []
  /** What arrived, in order: the type of a text, the number of a frame. */
  const order: (string | number)[] = []
  ws.onmessage = (event) => {
    if (typeof event.data !== "string") {
      frames.push(new Uint8Array(event.data))
      return void order.push(number(frames.at(-1)!))
    }
    texts.push(JSON.parse(event.data))
    order.push(texts.at(-1)!.type)
  }
  const until = async (predicate: () => boolean, ms = 3_000) => {
    const deadline = Date.now() + ms
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition not reached")
      await Bun.sleep(5)
    }
  }
  const ack = () => ws.send(JSON.stringify({ type: "ack", n: frames.length }))
  return {
    ws,
    frames,
    texts,
    order,
    until,
    ack,
    opened: new Promise((resolve) => (ws.onopen = resolve)).then(() => {
      if (options.acknowledge) ws.send(JSON.stringify({ type: "ack", n: 0 }))
    }),
  }
}

describe("frame delivery", () => {
  test("an acknowledging viewer gets at most three frames in flight, then the newest one", async () => {
    const hub = await serve()
    const slow = client(hub.url("view"), { acknowledge: true })
    const fast = client(hub.url("view"))
    await Promise.all([slow.opened, fast.opened])
    await slow.until(() => hub.sinks.length === 1 && slow.texts.some((text) => text.type === "hello"))
    await Bun.sleep(20)
    const sink = hub.sinks[0]!
    Array.from({ length: 20 }, (_, index) => sink.frame(payload(index + 1)))
    await fast.until(() => fast.frames.length === 20)
    await Bun.sleep(50)
    // The slow viewer never acknowledged: three frames went out, the rest wait as one (the newest).
    expect(slow.frames.map(number)).toEqual([1, 2, 3])
    expect(sink.ready?.()).toBe(true)
    slow.ack()
    await slow.until(() => slow.frames.length === 4)
    expect(number(slow.frames[3]!)).toBe(20)
    expect(fast.frames.map(number)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1))
    const streams = hub.broker.streams()
    expect(streams[0]!.viewers).toContainEqual(expect.objectContaining({ acknowledging: true, replaced: 16 }))
    slow.ws.close()
    fast.ws.close()
  })

  test("the last frame after a burst still arrives when the viewer catches up", async () => {
    const hub = await serve()
    const viewer = client(hub.url("view"), { acknowledge: true })
    await viewer.opened
    await viewer.until(() => hub.sinks.length === 1)
    await Bun.sleep(20)
    const sink = hub.sinks[0]!
    Array.from({ length: 8 }, (_, index) => sink.frame(payload(index + 1)))
    await viewer.until(() => viewer.frames.length === 3)
    // The screen stopped changing: no new frame will come, but acknowledging releases the held-back last one.
    const ready = sink.whenReady?.()
    viewer.ack()
    await viewer.until(() => viewer.frames.length === 4)
    expect(number(viewer.frames.at(-1)!)).toBe(8)
    await ready
    viewer.ws.close()
  })

  test("upgrading the socket to control keeps the stream, and the stream outlives a reconnect", async () => {
    const hub = await serve()
    const viewer = client(hub.url("view"))
    await viewer.opened
    await viewer.until(() => hub.sinks.length === 1)
    hub.sinks[0]!.frame(payload(1))
    await viewer.until(() => viewer.frames.length === 1)
    expect(viewer.texts[0]).toMatchObject({ type: "features", ack: true, auth: true })
    const taken = await hub.broker.control(hub.resource.id, "take")
    viewer.ws.send(JSON.stringify({ type: "auth", ticket: hub.broker.ticket(hub.resource.id, "control").ticket }))
    await viewer.until(() => viewer.texts.some((text) => text.type === "control" && text.mine === true))
    expect(taken.token).toBeDefined()
    viewer.ws.send(JSON.stringify({ type: "input", events: [{ type: "key", key: "Enter" }] }))
    await viewer.until(() => hub.inputs.length === 1)
    viewer.ws.close()
    // Reconnecting within the grace period finds the same capture and its last frame at once.
    const again = client(hub.url("view"))
    await again.opened
    await again.until(() => again.frames.length === 1)
    expect(number(again.frames[0]!)).toBe(1)
    expect(hub.started.count).toBe(1)
    again.ws.close()
  })

  test("MJPEG holds back by bytes and serves the newest part once the client reads", async () => {
    const hub = await serve()
    // Bun sends the response head with the first part, so start the request before frames exist.
    const responding = fetch(hub.url("view", "stream", "http"))
    await new Promise<void>((resolve) => {
      const wait = () => (hub.sinks.length > 0 ? resolve() : setTimeout(wait, 5))
      wait()
    })
    const sink = hub.sinks[0]!
    // 1,500 frames of 100 KB nobody reads: only about the 512 KiB budget may queue.
    Array.from({ length: 1_500 }, (_, index) => sink.frame(payload(index + 1, 100_000)))
    const response = await responding
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform")
    expect(response.headers.get("x-accel-buffering")).toBe("no")
    const streams = hub.broker.streams()
    const viewer = streams[0]!.viewers[0]!
    expect(viewer.bytes).toBeLessThan(1_000_000)
    expect(viewer.replaced).toBeGreaterThan(1_400)
    const reader = response.body!.getReader()
    const received: number[] = []
    const state = { buffer: Buffer.alloc(0) }
    const deadline = Date.now() + 5_000
    while (!received.includes(1_500) && Date.now() < deadline) {
      const chunk = await reader.read()
      if (chunk.done) break
      state.buffer = Buffer.concat([state.buffer, chunk.value])
      const parse = (): void => {
        const end = state.buffer.indexOf("\r\n\r\n")
        if (end < 0) return
        const length = Number(/Content-Length: (\d+)/.exec(state.buffer.subarray(0, end).toString())?.[1])
        if (state.buffer.byteLength < end + 4 + length + 2) return
        received.push(state.buffer.readUInt32BE(end + 4))
        state.buffer = state.buffer.subarray(end + 4 + length + 2)
        parse()
      }
      parse()
    }
    expect(received).toContain(1_500)
    expect(received.length).toBeLessThan(20)
    await reader.cancel()
  })
})

test("video reaches a viewer only from a keyframe on, and only while every viewer can show it", async () => {
  const hub = await serve()
  const first = client(`${hub.url("view")}&formats=h264,jpeg`, { acknowledge: true })
  await first.opened
  await first.until(() => hub.sinks.length === 1)
  const sink = hub.sinks[0]!
  const asked: unknown[] = []
  sink.onFormat?.((format) => asked.push(format))
  sink.onKeyframe?.((behind) => asked.push({ behind }))
  expect(sink.format?.()).toBe("h264")
  sink.hello({ format: "h264", width: 2, height: 2, codec: "" })
  const unit = (index: number, keyframe = false) => sink.frame(payload(index), { keyframe })
  unit(1, true)
  unit(2)
  await first.until(() => first.frames.length === 2)
  first.ack()

  // Joining later: the last keyframe is old, and what follows it builds on frames this viewer never got.
  const second = client(`${hub.url("view")}&formats=h264`, { acknowledge: true })
  await second.opened
  await second.until(() => second.texts.some((text) => text.type === "hello"))
  expect(asked.splice(0)).toEqual([{ behind: false }])
  unit(3)
  unit(4, true)
  unit(5)
  await second.until(() => second.frames.length === 2)
  expect(second.frames.map(number)).toEqual([4, 5])

  // A network that takes no more: nothing is skipped in the middle; it starts over once what was on the way arrived.
  first.ack()
  await Bun.sleep(20)
  Array.from({ length: 20 }, (_, index) => unit(6 + index))
  await first.until(() => first.frames.length === 5 + 12)
  await Bun.sleep(50)
  expect(asked).toEqual([])
  first.ack()
  second.ack()
  await first.until(() => asked.length > 0)
  expect(asked.splice(0)).toContainEqual({ behind: true })
  unit(30)
  unit(31, true)
  await first.until(() => number(first.frames.at(-1)!) === 31)
  expect(first.frames.map(number).slice(-2)).toEqual([17, 31])

  // An older app: pictures for everyone while it watches, and none of the video for it.
  const old = client(hub.url("view"))
  await old.opened
  await old.until(() => asked.includes("jpeg"))
  unit(32)
  sink.hello({ format: "jpeg", width: 2, height: 2 })
  unit(33)
  await old.until(() => old.frames.length > 0)
  expect(old.frames.map(number)).toEqual([33])
  expect(old.texts.filter((text) => text.type === "hello").map((text) => text.format)).toEqual(["jpeg"])
  old.ws.close()
  await first.until(() => asked.includes("h264"))
  first.ws.close()
  second.ws.close()
})

test("the frame that shows an input is told apart from the ones captured before it", async () => {
  const hub = await serve()
  await hub.broker.control(hub.resource.id, "take")
  const control = client(hub.url("control"))
  await control.opened
  await control.until(() => hub.sinks.length === 1)
  const key = { type: "key", key: "Enter" }
  control.ws.send(JSON.stringify({ type: "input", seq: 1, events: [key] }))
  control.ws.send(JSON.stringify({ type: "input", seq: 2, events: [key, key] }))
  await control.until(() => hub.inputs.length === 3)
  // Already being captured when the input was applied: it cannot show it.
  hub.sinks[0]!.frame(payload(1), { capturedAt: 999 })
  hub.sinks[0]!.frame(payload(2), { capturedAt: 1_000 })
  hub.sinks[0]!.frame(payload(3), { capturedAt: 1_001 })
  await control.until(() => control.frames.length === 3)
  expect(control.order.filter((item) => item === "echo" || typeof item === "number")).toEqual([1, "echo", 2, 3])
  expect(control.texts.filter((text) => text.type === "echo")).toEqual([{ type: "echo", seq: 2 }])
  control.ws.close()
})

describe("input queue", () => {
  test("coalesces a finger's moves and adjacent text, keeps order and limits the queue", async () => {
    const applied: ResourceProtocol.Input[] = []
    const gate = Promise.withResolvers<void>()
    const queue = makeInputQueue({
      apply: async (event) => {
        await gate.promise
        applied.push(event)
      },
      holds: () => true,
      failed: () => {},
      limit: 6,
    })
    const touch = (phase: "began" | "moved" | "ended", y: number, pointer?: number) => ({
      type: "touch" as const,
      phase,
      x: 0.5,
      y,
      ...(pointer ? { pointer } : {}),
    })
    queue.enqueue("t", [touch("began", 0.1)])
    const moves = Array.from({ length: 64 }, (_, index) => touch("moved", index / 100))
    expect(queue.enqueue("t", moves)).toBe(true)
    queue.enqueue("t", [touch("moved", 0.2, 1), touch("moved", 0.9), touch("moved", 0.3, 1)])
    queue.enqueue("t", [{ type: "text", text: "a" }, { type: "text", text: "ç" }, touch("ended", 0.9)])
    expect(queue.size).toBe(4)
    // Full: a key is refused, lifting a finger is not.
    queue.enqueue("t", [touch("began", 0.5, 2), { type: "key", key: "Enter" }])
    expect(queue.enqueue("t", [{ type: "key", key: "Tab" }])).toBe(false)
    expect(queue.enqueue("t", [touch("ended", 0.5, 2)])).toBe(true)
    gate.resolve()
    await queue.idle()
    expect(applied).toEqual([
      touch("began", 0.1),
      touch("moved", 0.9),
      touch("moved", 0.3, 1),
      { type: "text", text: "aç" },
      touch("ended", 0.9),
      touch("began", 0.5, 2),
      { type: "key", key: "Enter" },
      touch("ended", 0.5, 2),
    ])
  })

  test("inputs on their way keep their order; the hand-back waits for all of them before it lifts the finger", async () => {
    const sent: ResourceProtocol.Input[] = []
    const answers: (() => void)[] = []
    const queue = makeInputQueue({
      window: 3,
      apply: (event) => {
        sent.push(event)
        return new Promise((resolve) => answers.push(resolve))
      },
      holds: () => true,
      failed: () => {},
    })
    const touch = (phase: "began" | "moved" | "cancelled", y: number) => ({ type: "touch" as const, phase, x: 0.5, y })
    queue.enqueue("t", [touch("began", 0.1), touch("moved", 0.2)])
    queue.enqueue("t", [touch("moved", 0.3)])
    // No room for more: these become one.
    queue.enqueue("t", [touch("moved", 0.4), touch("moved", 0.5)])
    expect(sent).toEqual([touch("began", 0.1), touch("moved", 0.2), touch("moved", 0.3)])
    answers.shift()!()
    await Bun.sleep(0)
    expect(sent.at(-1)).toEqual(touch("moved", 0.5))
    const state = { done: false }
    const reset = queue.reset().then(() => (state.done = true))
    answers.splice(0, 2).forEach((answer) => answer())
    await Bun.sleep(0)
    expect(sent).toHaveLength(4)
    answers.shift()!()
    await Bun.sleep(0)
    expect(sent.at(-1)).toEqual(touch("cancelled", 0.5))
    expect(state.done).toBe(false)
    answers.shift()!()
    await reset
    expect(sent).toHaveLength(5)
  })

  test("nothing runs after control is given back, and fingers still down are lifted first", async () => {
    const hub = await serve()
    const gate = Promise.withResolvers<void>()
    hub.gate.open = gate.promise
    const taken = await hub.broker.control(hub.resource.id, "take")
    const control = client(hub.url("control"))
    await control.opened
    control.ws.send(
      JSON.stringify({
        type: "input",
        events: [
          { type: "touch", phase: "began", x: 0.1, y: 0.2 },
          ...Array.from({ length: 60 }, (_, index) => ({ type: "touch", phase: "moved", x: 0.1, y: index / 60 })),
          { type: "text", text: "segredo" },
        ],
      }),
    )
    await control.until(() => hub.broker.locks().length === 1)
    await Bun.sleep(30)
    const released = hub.broker.control(hub.resource.id, "release")
    gate.resolve()
    await released
    expect(taken.token).toBeDefined()
    // The `began` in flight finished, everything queued behind it was dropped, and the finger was lifted.
    expect(hub.inputs).toEqual([
      { type: "touch", phase: "began", x: 0.1, y: 0.2 },
      { type: "touch", phase: "cancelled", x: 0.1, y: 0.2 },
    ])
    await Bun.sleep(30)
    expect(hub.inputs).toHaveLength(2)
    control.ws.close()
  })
})

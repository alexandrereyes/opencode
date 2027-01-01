#!/usr/bin/env bun
/**
 * How long a touch on a rig device takes to show, and how fluid its screen and drags are (`docs/resources.md`,
 * "Measuring"): the real broker and rig adapter of a checkout over the real `rig x screen`, with the network between
 * the server and the device (`--leg`) and between the server and the viewer (`--viewer`) simulated.
 *
 *   rig get ios --ttl 1h      # its JSON is --device; give it back with rig release
 *   bun script/measure-resources.ts --device '<JSON>' [--leg 26] [--viewer 26] [--mbps 10] [--profile economy]
 *     [--formats h264,jpeg] [--taps 30] [--drags 10] [--rig <rig binary>] [--source <other checkout>] [--label text]
 *
 * `--leg` and `--viewer` are one-way milliseconds, `--mbps` the bandwidth towards the viewer. In pictures a touch counts
 * until the frame where the color changed; in video until the first one captured after it, which can come before. The
 * device opens a page of this script's in its browser (Chrome on Android, which has to be enabled): it changes color at
 * each touch, reports what it got of each drag and, for the frame rate, scrolls a page full of text. Runs on the
 * device's machine; prints one line of JSON.
 */
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"

/** What goes through arrives `ms` later, in order, at most at `mbps`. */
function wire(ms: number, mbps: number, write: (chunk: Uint8Array) => void) {
  const queue: { at: number; chunk: Uint8Array }[] = []
  let free = 0
  let timer: Timer | undefined
  const pump = () => {
    while (queue[0] && queue[0].at <= performance.now() + 0.3) write(queue.shift()!.chunk)
    timer = queue[0] && setTimeout(pump, Math.max(0, queue[0].at - performance.now()))
  }
  return (chunk: Uint8Array) => {
    for (let start = 0; start < chunk.byteLength; start += 16_384) {
      const part = chunk.slice(start, start + 16_384)
      free = Math.max(free, performance.now()) + (part.byteLength * 8) / (mbps * 1_000)
      queue.push({ at: free + ms, chunk: part })
    }
    timer ??= setTimeout(pump, ms)
  }
}

// As the broker runs it (`rig view <allocation>`): the device's own `rig x screen`, `MEASURE_LEG` ms away.
if (process.argv[2] === "view") {
  const device = JSON.parse(process.env.MEASURE_DEVICE!)
  const leg = Number(process.env.MEASURE_LEG)
  const address =
    device.plataforma === "ios"
      ? ["--udid", device.udid]
      : ["--serial", device.serial, "--sdk", path.join(os.homedir(), "Library/Android/sdk")]
  const screen = Bun.spawn(
    [process.env.MEASURE_RIG!, "x", "screen", "--platform", device.plataforma, "--name", device.nome, ...address],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  )
  const output = Bun.stdout.writer()
  const down = wire(leg, Infinity, (chunk) => {
    output.write(chunk)
    void output.flush()
  })
  const up = wire(leg, Infinity, (chunk) => {
    screen.stdin.write(chunk)
    void screen.stdin.flush()
  })
  process.on("SIGTERM", () => void screen.stdin.end())
  void (async () => {
    for await (const chunk of Bun.stdin.stream()) up(chunk)
    await Bun.sleep(leg + 20)
    void screen.stdin.end()
  })()
  for await (const chunk of screen.stdout) down(chunk)
  await Bun.sleep(leg + 20)
  process.exit(await screen.exited)
}

const { values: options } = parseArgs({
  options: {
    device: { type: "string" },
    rig: { type: "string", default: path.join(os.homedir(), ".local/bin/rig") },
    source: { type: "string", default: path.resolve(import.meta.dirname, "../../..") },
    leg: { type: "string", default: "26" },
    viewer: { type: "string", default: "26" },
    mbps: { type: "string", default: "Infinity" },
    profile: { type: "string", default: "standard" },
    formats: { type: "string", default: "jpeg" },
    taps: { type: "string", default: "30" },
    drags: { type: "string", default: "10" },
    label: { type: "string", default: "" },
  },
})
if (!options.device) throw new Error("--device: the JSON `rig get` printed")
const device: { nome: string; plataforma: "ios" | "android"; udid?: string; serial?: string } = JSON.parse(
  options.device,
)

type Gesture = { points: number; ms: number }
const gestures: Gesture[] = []
const scrolling = { on: false }
const page = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const route = new URL(request.url).pathname
    if (route === "/scrolling") return Response.json(scrolling.on)
    if (route === "/gesture") gestures.push((await request.json()) as Gesture)
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
  },
})
const html = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;overflow:hidden;touch-action:none;background:#1e88e5;color:#fff}
#list{position:absolute;top:160px;font:15px/20px sans-serif;display:none;pointer-events:none}</style><div id=list></div><script>
let touches = 0, gesture, y = 0
list.innerHTML = Array.from({ length: 400 }, (_, i) => "Linha " + i + " de uma lista que rola sem parar " + i * 7919 % 9973).join("<br>")
addEventListener("touchstart", () => {
  document.body.style.background = ++touches % 2 ? "#e53935" : "#1e88e5"
  gesture = { at: performance.now(), points: 0 }
})
addEventListener("touchmove", (event) => { event.preventDefault(); gesture.points++ }, { passive: false })
addEventListener("touchend", () => fetch("/gesture", { method: "POST",
  body: JSON.stringify({ points: gesture.points, ms: performance.now() - gesture.at }) }))
const draw = () => {
  if (list.style.display === "block") list.style.transform = "translateY(" + -(y = (y + 6) % 4000) + "px)"
  requestAnimationFrame(draw)
}
draw()
setInterval(async () => { list.style.display = await (await fetch("/scrolling")).json() ? "block" : "none" }, 300)
</script>`

const source = path.join(options.source, "packages/plugin-app-custom/src/resources")
const { createBroker }: typeof import("../src/resources/broker.js") = await import(path.join(source, "broker.ts"))
const { makeRigAdapter }: typeof import("../src/resources/adapters/rig-view.js") = await import(
  path.join(source, "adapters/rig-view.ts")
)
const { project }: typeof import("../src/resources/rig.js") = await import(path.join(source, "rig.ts"))
Object.assign(process.env, {
  MEASURE_DEVICE: options.device,
  MEASURE_RIG: options.rig,
  MEASURE_LEG: options.leg,
})
const adapter = makeRigAdapter({ command: () => import.meta.path })
const allocation = { ...device, id: "measure", maquina: "here", estado: "pronto", modo: "manual", portas: undefined }
const devices = project(
  { agora: Date.now(), maquinas: [{ nome: "here", ok: true }], alocacoes: [allocation] },
  Date.now(),
)
const broker = createBroker({
  browse: {
    snapshot: () => Promise.reject(new Error("no browser")),
    stream: async () => {},
    input: async () => {},
  },
  rig: {
    source: {
      watch: (listener) => {
        listener(devices)
        return () => {}
      },
    },
    adapter,
  },
  machine: async () => undefined,
})
await broker.start({ port: 0 })

/** The network between the viewer and the server. */
type Ends = { up?: Bun.Socket<undefined>; send: (chunk: Uint8Array) => void; flush: () => void }
const network = Bun.listen<Ends>({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    async open(socket) {
      const waiting: Uint8Array[] = []
      const flush = () => {
        while (waiting[0]) {
          const written = Math.max(0, socket.write(waiting[0]))
          if (written < waiting[0].byteLength) return void (waiting[0] = waiting[0].subarray(written))
          waiting.shift()
        }
      }
      const down = wire(Number(options.viewer), Number(options.mbps), (chunk) => {
        waiting.push(chunk)
        flush()
      })
      const early: Uint8Array[] = []
      socket.data = { send: (chunk) => early.push(chunk), flush }
      const up = await Bun.connect({
        hostname: "127.0.0.1",
        port: broker.port(),
        socket: { data: (_, chunk) => down(new Uint8Array(chunk)), close: () => void socket.end() },
      })
      const send = wire(Number(options.viewer), Infinity, (chunk) => void up.write(chunk))
      early.forEach(send)
      socket.data = { up, send, flush }
    },
    data: (socket, chunk) => socket.data.send(new Uint8Array(chunk)),
    drain: (socket) => socket.data.flush(),
    close: (socket) => void socket.data.up?.end(),
  },
})

const open =
  device.plataforma === "ios"
    ? ["xcrun", "simctl", "openurl", device.udid!, page.url.href]
    : [
        path.join(os.homedir(), "Library/Android/sdk/platform-tools/adb"),
        ...["-s", device.serial!, "shell", "am", "start", "-a", "android.intent.action.VIEW"],
        ...["-d", `http://10.0.2.2:${page.port}/`, "com.android.chrome"],
      ]
await Bun.spawn(open, { stdout: "ignore" }).exited
await Bun.sleep(4_000)

const id = devices[0]!.id
await broker.control(id, "take")
const ticket = broker.ticket(id, "control")
const socket = new WebSocket(
  `ws://127.0.0.1:${network.port}${ticket.path}/stream?ticket=${ticket.ticket}&formats=${options.formats}`,
)
socket.binaryType = "arraybuffer"
const opened = performance.now()
const seen = { frames: 0, bytes: 0, at: 0, format: "", size: "", echo: false, next: -1, ended: "" }
const waiters = new Map<number, (at: number) => void>()
const say = (message: object) => socket.send(JSON.stringify(message))
socket.onmessage = (event) => {
  const at = performance.now()
  if (typeof event.data !== "string") {
    Object.assign(seen, { frames: seen.frames + 1, bytes: seen.bytes + event.data.byteLength, at })
    say({ type: "ack", n: seen.frames })
    // An older server does not say which frame shows the touch: on a screen standing still, the next one does.
    const shown = seen.echo ? seen.next : Math.max(...waiters.keys())
    waiters.get(shown)?.(at)
    waiters.delete(shown)
    return
  }
  const message = JSON.parse(event.data)
  if (message.type === "features") {
    seen.echo = message.echo === true
    say({ type: "ack", n: 0 })
    if (options.profile !== "standard") say({ type: "profile", value: options.profile })
  }
  if (message.type === "hello")
    Object.assign(seen, { format: message.format, size: `${message.width}x${message.height}` })
  if (message.type === "echo") seen.next = message.seq
  if (message.type === "error" || message.type === "end") seen.ended = event.data
}

async function until(condition: () => boolean, ms: number) {
  const deadline = performance.now() + ms
  while (!condition() && performance.now() < deadline) await Bun.sleep(2)
  return condition()
}
/** Pictures stop with the screen; video goes on, and there only the server says which frame comes after the touch. */
const still = () => (seen.format === "h264" ? Bun.sleep(350) : until(() => performance.now() - seen.at > 250, 5_000))
const counter = { seq: 0 }
const touch = (phase: "began" | "moved" | "ended", y: number) => {
  const seq = ++counter.seq
  say({ type: "input", events: [{ type: "touch", phase, x: 0.5, y }], ...(seen.echo ? { seq } : {}) })
  return seq
}
/** Milliseconds from a finger going down to the frame that shows it. */
async function tap() {
  const at = performance.now()
  const seq = touch("began", 0.6)
  const shown = await Promise.race([new Promise<number>((resolve) => waiters.set(seq, resolve)), Bun.sleep(3_000)])
  waiters.delete(seq)
  touch("ended", 0.6)
  return shown ? [shown - at] : []
}
const spread = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (share: number) =>
    Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]?.toFixed(1))
  return { n: sorted.length, p50: at(0.5), p90: at(0.9) }
}

if (!(await until(() => seen.frames > 0, 40_000))) throw new Error(`no frame: ${seen.ended || "the device is silent"}`)
const firstFrameMs = Math.round(seen.at - opened)
await Bun.sleep(1_500)

const taps: number[] = []
while (taps.length < Number(options.taps) && !seen.ended) {
  await still()
  taps.push(...(await tap()))
}

const drags: { rate: number; stretch: number }[] = []
const steps = 24
for (const _ of Array(Number(options.drags))) {
  await Bun.sleep(300)
  const before = gestures.length
  const start = performance.now()
  touch("began", 0.8)
  for (const step of Array(steps).keys()) {
    await Bun.sleep(Math.max(0, start + ((step + 1) * 1_000) / 60 - performance.now()))
    touch("moved", 0.8 - (0.5 * (step + 1)) / steps)
  }
  const ms = performance.now() - start
  touch("ended", 0.3)
  if (!(await until(() => gestures.length > before, 4_000))) continue
  const gesture = gestures.at(-1)!
  drags.push({ rate: gesture.points / (gesture.ms / 1_000), stretch: gesture.ms - ms })
}

scrolling.on = true
await Bun.sleep(1_500)
const from = { ...seen, at: performance.now() }
await Bun.sleep(6_000)
const seconds = (performance.now() - from.at) / 1_000
const frames = seen.frames - from.frames
const bytes = seen.bytes - from.bytes
const moving: number[] = []
if (seen.echo)
  for (const _ of Array(15)) {
    moving.push(...(await tap()))
    await Bun.sleep(200)
  }

console.log(
  JSON.stringify({
    label: options.label,
    device: device.plataforma,
    network: `${options.leg}+${options.viewer} ms, ${options.mbps} Mbit/s, ${options.profile}`,
    format: `${seen.format} ${seen.size}`,
    firstFrameMs,
    touchMs: spread(taps),
    touchWhileScrollingMs: spread(moving),
    dragPointsPerSecond: spread(drags.map((drag) => drag.rate)),
    dragStretchMs: spread(drags.map((drag) => drag.stretch)),
    framesPerSecond: Number((frames / seconds).toFixed(1)),
    kilobytesPerFrame: Number((bytes / 1_024 / Math.max(1, frames)).toFixed(1)),
    megabitsPerSecond: Number(((bytes * 8) / seconds / 1e6).toFixed(2)),
    ...(seen.ended ? { ended: seen.ended } : {}),
  }),
)
socket.close()
await broker.control(id, "release")
broker.close()
adapter.close()
// The device's machine stops what it started there.
await Bun.sleep(3_000)
process.exit(0)

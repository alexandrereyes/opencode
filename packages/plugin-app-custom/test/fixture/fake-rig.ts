#!/usr/bin/env bun
/**
 * A `rig` whose `view <allocation>` speaks the protocol of `docs/resources.md` ("rig view"), without a device. It is
 * written here from the document, not from the plugin's code. `FAKE_RIG_LOG` gets one JSON line per start and message;
 * `frame <n>` lines appended to `FAKE_RIG_LOG.frames` become frames.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs"

const [action, allocation] = process.argv.slice(2)
const log = process.env.FAKE_RIG_LOG!
const note = (value: unknown) => appendFileSync(log, `${JSON.stringify(value)}\n`)
// Like the real one, a compiled Bun binary: with `BUN_BE_BUN` it would not be the rig.
if (process.env.BUN_BE_BUN || action !== "view") process.exit(4)
note({ start: allocation, pid: process.pid })
if (allocation === "a-broken") {
  console.error("aparelho fora do ar")
  process.exit(1)
}

function send(kind: number, payload: Uint8Array) {
  const message = Buffer.alloc(5 + payload.byteLength)
  message.writeUInt8(kind, 0)
  message.writeUInt32BE(payload.byteLength, 1)
  message.set(payload, 5)
  // In pieces, as a pipe may deliver it.
  process.stdout.write(message.subarray(0, 3))
  process.stdout.write(message.subarray(3))
}
const json = (value: unknown) => send(1, Buffer.from(JSON.stringify(value)))

const jpeg =
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AN//Z"
let sent = 0
let acked = 0
let streaming = false
let taken = 0
let late: unknown
const pump = () => {
  if (!streaming || !existsSync(`${log}.frames`)) return
  // The file exists, empty, for an instant before its first line.
  const frames = readFileSync(`${log}.frames`, "utf8").split("\n").filter(Boolean)
  while (taken < frames.length && sent - acked < 3) {
    const frame = Buffer.alloc(14)
    frame.writeUInt8(1, 0)
    frame.writeUInt8(1, 1)
    frame.writeDoubleBE(1_000 + taken, 2)
    frame.writeUInt32BE(Number(frames[taken]), 10)
    taken++
    sent++
    send(2, frame)
  }
}
setInterval(pump, 5)

function receive(message: { type: string; id?: string; n?: number; event?: { type: string; text?: string } }) {
  note(message)
  if (message.type === "start" && !streaming) {
    streaming = true
    json({ type: "hello", format: "jpeg", width: 390, height: 844 })
    json({ type: "meta", value: { rotation: 90 } })
  }
  if (message.type === "ack") acked = message.n ?? 0
  if (message.type === "snapshot")
    json({ type: "snapshot", id: message.id, mime: "image/jpeg", data: jpeg, width: 1, height: 1 })
  if (message.type === "input") {
    const fails = message.event?.text === "falha"
    const answer = { type: "input_ack", id: message.id, ...(fails ? { error: "could not type falha" } : {}) }
    // Far away: this one is answered only once the next input has arrived.
    if (message.event?.text === "longe") return void (late = answer)
    if (late) json(late)
    late = undefined
    json(answer)
  }
  if (message.type === "stop") process.exit(0)
}

json({ type: "ready" })
let buffer = Buffer.alloc(0)
for await (const chunk of process.stdin) {
  buffer = Buffer.concat([buffer, chunk])
  while (buffer.byteLength >= 5 && buffer.byteLength >= 5 + buffer.readUInt32BE(1)) {
    const end = 5 + buffer.readUInt32BE(1)
    if (buffer.readUInt8(0) === 1) receive(JSON.parse(buffer.subarray(5, end).toString()))
    buffer = buffer.subarray(end)
  }
}
process.exit(0)

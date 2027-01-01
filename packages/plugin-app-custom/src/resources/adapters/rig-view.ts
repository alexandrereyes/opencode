import { randomUUID } from "node:crypto"
import { Option, Schema } from "effect"
import { FrameFormat, type Input } from "../protocol.js"
import { rigPrefix } from "../rig.js"
import type { Adapter, Entry, Image, StreamSink } from "./types.js"

/**
 * The screen and input of the rig's devices: one `rig view <allocation>` process per device, whatever machine runs it,
 * shared by its viewers, snapshots and input. The protocol is in `docs/resources.md`, "rig view".
 */

export const viewSettings = {
  /** A device nobody watches keeps its process this long: an iOS stream takes about 5 s to start again. */
  lingerMs: 90_000,
  readyMs: 30_000,
  snapshotMs: 30_000,
  /** Inputs sent without waiting for the answers: the rig applies them in order, and may be 50 ms away or more. */
  inputWindow: 8,
  /** Above the 15 s the rig gives a simulator to paste a text. */
  inputMs: 20_000,
  /**
   * How long a process may take to end by itself once told to: the rig gives the device's machine 8 s to stop what it
   * started there (an iOS simulator's capture).
   */
  stopMs: 10_000,
}

export const kinds = { json: 1, frame: 2 } as const
const headerBytes = 5
/** Far above any frame or snapshot: a longer message is a stream out of step. */
const maxMessageBytes = 64 * 1024 * 1024

const Size = { width: Schema.optional(Schema.Int), height: Schema.optional(Schema.Int) }
const Message = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({
    type: Schema.Literal("hello"),
    format: FrameFormat,
    width: Schema.Number,
    height: Schema.Number,
    scale: Schema.optional(Schema.Number),
    codec: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("meta"), value: Schema.Record(Schema.String, Schema.Unknown) }),
  Schema.Struct({ type: Schema.Literal("notice"), message: Schema.String }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    id: Schema.String,
    mime: Schema.Literals(["image/jpeg", "image/png"]),
    data: Schema.String,
    ...Size,
  }),
  Schema.Struct({ type: Schema.Literal("snapshot_error"), id: Schema.String, message: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("input_ack"),
    id: Schema.String,
    error: Schema.optional(Schema.String),
    at: Schema.optional(Schema.Number),
  }),
])
type Message = typeof Message.Type
const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

/** One message: `[u8 kind][u32 big-endian length][payload]`. */
export function encodeMessage(kind: number, payload: Uint8Array) {
  const message = new Uint8Array(headerBytes + payload.byteLength)
  message[0] = kind
  new DataView(message.buffer).setUint32(1, payload.byteLength)
  message.set(payload, headerBytes)
  return message
}

/** Splits a byte stream into messages, however its chunks fall. Throws when the stream is out of step. */
export function messageReader(receive: (kind: number, payload: Uint8Array) => void) {
  let chunks: Uint8Array[] = []
  let size = 0
  let needed = headerBytes
  return (chunk: Uint8Array) => {
    chunks.push(chunk)
    size += chunk.byteLength
    if (size < needed) return
    const buffer = chunks.length === 1 ? chunk : Buffer.concat(chunks)
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    let offset = 0
    needed = headerBytes
    while (buffer.byteLength - offset >= headerBytes) {
      const length = view.getUint32(offset + 1)
      if (length > maxMessageBytes) throw new Error("rig view: message too long")
      if (buffer.byteLength - offset < headerBytes + length) {
        needed = headerBytes + length
        break
      }
      receive(buffer[offset]!, buffer.subarray(offset + headerBytes, offset + headerBytes + length))
      offset += headerBytes + length
    }
    chunks = offset < buffer.byteLength ? [buffer.subarray(offset)] : []
    size = buffer.byteLength - offset
  }
}

interface Waiter<A> {
  readonly resolve: (value: A) => void
  readonly reject: (error: Error) => void
}

type View = ReturnType<typeof open>

/** `command` is the `rig` executable, looked up again for each process. */
export function makeRigAdapter(options: { readonly command: () => string | undefined }): Adapter & {
  /** Ends every process at once (the server is going away). */
  readonly close: () => void
} {
  const views = new Map<string, View>()

  const viewOf = (entry: Entry) => {
    const existing = views.get(entry.id)
    if (existing) return existing
    const command = options.command()
    if (!command) throw new Error("O rig não está neste servidor.")
    const view = open(command, entry.id.slice(rigPrefix.length), () => {
      if (views.get(entry.id) === view) views.delete(entry.id)
    })
    views.set(entry.id, view)
    return view
  }

  return {
    lingerMs: viewSettings.lingerMs,
    paced: true,
    inputWindow: viewSettings.inputWindow,
    async snapshot(entry, maxWidth) {
      return viewOf(entry).snapshot(maxWidth)
    },
    async stream(entry, sink, signal) {
      return viewOf(entry).stream(sink, signal)
    },
    async input(entry, event) {
      return viewOf(entry).input(event)
    },
    async forget(entry) {
      views.get(entry.id)?.kill()
    },
    close: () => views.forEach((view) => view.kill()),
  }
}

/** One `rig view` process. `ended` is called once, as soon as it takes no more work. */
function open(command: string, allocation: string, ended: () => void) {
  const child = Bun.spawn([command, "view", allocation], {
    // The rig is a compiled Bun binary: with `BUN_BE_BUN` (a server run by `bun`) it would be Bun itself.
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "BUN_BE_BUN")),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const ready = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const snapshots = new Map<string, Waiter<Image>>()
  const inputs = new Map<string, Waiter<number | undefined>>()
  let sink: StreamSink | undefined
  let hello: Extract<Message, { type: "hello" }> | undefined
  let meta: Record<string, unknown> | undefined
  let last: Uint8Array | undefined
  let failure: Error | undefined
  let over = false
  let received = 0
  let users = 0
  let usedAt = Date.now()
  let idle: ReturnType<typeof setTimeout> | undefined
  let said = ""
  // Whoever waits hears of it; without anyone waiting it is no unhandled rejection.
  ready.promise.catch(() => undefined)

  const send = (message: Record<string, unknown>) => {
    if (over) return
    try {
      child.stdin.write(encodeMessage(kinds.json, encoder.encode(JSON.stringify(message))))
      // A process that died meanwhile: its exit says so.
      void Promise.resolve(child.stdin.flush()).catch(() => undefined)
    } catch {}
  }

  /** Takes no more work: everything waiting fails, the stream ends. */
  const finish = (error?: Error) => {
    if (over) return
    over = true
    failure ??= error
    clearTimeout(idle)
    const reason = failure ?? new Error("O rig encerrou a visualização do aparelho.")
    ready.reject(reason)
    for (const waiter of [...snapshots.values(), ...inputs.values()]) waiter.reject(reason)
    snapshots.clear()
    inputs.clear()
    ended()
    closed.resolve()
  }

  const kill = (error?: Error) => {
    finish(error)
    child.kill()
    const force = setTimeout(() => child.kill("SIGKILL"), viewSettings.stopMs)
    force.unref()
    void child.exited.then(() => clearTimeout(force))
  }

  /** Nobody uses it any more: lets it end by itself, which stops what it started on the device's machine. */
  const close = () => {
    send({ type: "stop" })
    finish()
    try {
      void Promise.resolve(child.stdin.end()).catch(() => undefined)
    } catch {}
    const force = setTimeout(() => kill(), viewSettings.stopMs)
    force.unref()
    void child.exited.then(() => clearTimeout(force))
  }

  const receive = (message: Message) => {
    switch (message.type) {
      case "ready":
        return ready.resolve()
      case "hello": {
        const { type: _, ...rest } = message
        hello = message
        return sink?.hello(rest)
      }
      case "meta":
        meta = message.value
        return sink?.meta(message.value)
      case "notice":
        return sink?.notice?.(message.message)
      case "error":
        return kill(new Error(message.message))
      case "snapshot": {
        const data = new Uint8Array(Buffer.from(message.data, "base64"))
        const { width, height } = message
        snapshots.get(message.id)?.resolve({ mime: message.mime, data, ...(width && height ? { width, height } : {}) })
        return
      }
      case "snapshot_error":
        return snapshots.get(message.id)?.reject(new Error(message.message))
      case "input_ack": {
        const waiter = inputs.get(message.id)
        // The rig's reason could repeat what was typed: it goes no further.
        return message.error === undefined
          ? waiter?.resolve(message.at)
          : waiter?.reject(new Error("rig view input failed"))
      }
    }
  }

  /**
   * Tells the process how many frames were taken, once some viewer can take another: it keeps few on the way, so a
   * slow viewer, or none, holds the capture back where it happens.
   */
  let acking: StreamSink | undefined
  const acknowledge = (signal: AbortSignal) => {
    const target = sink
    if (!target || acking === target) return
    acking = target
    void Promise.resolve(target.whenReady?.(signal)).then(() => {
      if (acking === target) acking = undefined
      if (!signal.aborted) send({ type: "ack", n: received })
    })
  }
  let streaming: AbortSignal | undefined

  const read = messageReader((kind, payload) => {
    if (kind === kinds.frame) {
      received++
      last = payload
      sink?.encoded?.(payload)
      if (streaming) acknowledge(streaming)
      return
    }
    // A kind or message of a newer rig is not for this version.
    if (kind !== kinds.json) return
    const message = Option.getOrUndefined(decodeMessage(decoder.decode(payload)))
    if (message) receive(message)
  })

  void (async () => {
    for await (const chunk of child.stdout) if (!over) read(chunk)
  })().catch((error: unknown) => kill(error instanceof Error ? error : new Error(String(error))))
  const complaining = (async () => {
    const text = new TextDecoder()
    for await (const chunk of child.stderr) said = (said + text.decode(chunk, { stream: true })).slice(-2_000)
  })().catch(() => undefined)
  void child.exited.then(async (code) => {
    await Promise.race([complaining, Bun.sleep(200)])
    const last = said.trim().split("\n").at(-1)
    finish(code === 0 ? undefined : new Error(last || `rig view terminou com ${code}`))
  })

  const use = async <A>(work: () => Promise<A>) => {
    users++
    clearTimeout(idle)
    try {
      await within(ready.promise, viewSettings.readyMs, "O aparelho não respondeu a tempo.").catch((error: Error) => {
        kill(error)
        throw error
      })
      return await work()
    } finally {
      users--
      if (users === 0 && !over) {
        const left = usedAt + viewSettings.lingerMs - Date.now()
        if (left <= 0) close()
        else {
          idle = setTimeout(close, left)
          idle.unref()
        }
      }
    }
  }

  /** Sends a request and waits for the answer with its `id`. */
  const ask = async <A>(waiters: Map<string, Waiter<A>>, message: Record<string, unknown>, ms: number) => {
    if (failure || over) throw failure ?? new Error("O rig encerrou a visualização do aparelho.")
    const id = randomUUID()
    const answer = Promise.withResolvers<A>()
    waiters.set(id, answer)
    send({ ...message, id })
    return within(answer.promise, ms, "O aparelho não respondeu a tempo.").finally(() => {
      waiters.delete(id)
      usedAt = Date.now()
    })
  }

  return {
    kill,
    snapshot: (maxWidth?: number) =>
      use(() => ask(snapshots, { type: "snapshot", ...(maxWidth ? { maxWidth } : {}) }, viewSettings.snapshotMs)),
    input: (event: Input) => use(() => ask(inputs, { type: "input", event }, viewSettings.inputMs)),
    /** Runs until `signal` aborts; the broker has already waited `lingerMs` for another viewer by then. */
    stream: (target: StreamSink, signal: AbortSignal) =>
      use(async () => {
        if (signal.aborted) return
        sink = target
        streaming = signal
        // Kept warm since an earlier stream: the rig streams on without repeating itself, and a still screen sends
        // nothing new, so what it already said and showed comes first.
        if (hello) {
          const { type: _, ...rest } = hello
          target.hello(rest)
        }
        if (meta) target.meta(meta)
        const filming = hello?.format === "h264"
        if (last && !filming) target.encoded?.(last)
        target.onProfile?.((value) => send({ type: "profile", value }))
        target.onFormat?.((value) => send({ type: "format", value }))
        target.onKeyframe?.((behind) => send({ type: "keyframe", behind }))
        send({ type: "start", profile: target.profile?.() ?? "standard", format: target.format?.() ?? "jpeg" })
        if (filming) send({ type: "keyframe" })
        send({ type: "ack", n: received })
        const aborted = Promise.withResolvers<void>()
        signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        await Promise.race([aborted.promise, closed.promise])
        if (sink === target) {
          sink = undefined
          streaming = undefined
        }
        if (!signal.aborted && failure) throw failure
      }),
  }
}

function within<A>(promise: Promise<A>, ms: number, message: string) {
  return new Promise<A>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

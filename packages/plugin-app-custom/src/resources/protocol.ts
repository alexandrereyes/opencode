export * as ResourceProtocol from "./protocol.js"

import { optional } from "@opencode/schema/schema"
import { Schema } from "effect"

/**
 * Wire protocol between clients (the iOS viewer) and the resources broker. See `docs/resources.md`.
 *
 * Coordinates are normalized to the streamed frame: `x` and `y` in [0, 1], origin at the top left.
 */
const Unit = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

export const Touch = Schema.Struct({
  type: Schema.Literal("touch"),
  phase: Schema.Literals(["began", "moved", "ended", "cancelled"]),
  x: Unit,
  y: Unit,
  /** Finger index for multi-touch; 0 for the first finger. */
  pointer: optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))),
})

/** Wheel or two-finger scroll at a point; deltas are fractions of the frame size (positive = content moves up/left). */
export const Scroll = Schema.Struct({
  type: Schema.Literal("scroll"),
  x: Unit,
  y: Unit,
  dx: Schema.Number.check(Schema.isBetween({ minimum: -10, maximum: 10 })),
  dy: Schema.Number.check(Schema.isBetween({ minimum: -10, maximum: 10 })),
})

/** A named key (`Enter`, `Backspace`, `Tab`, `Escape`, `ArrowUp`…, DOM `KeyboardEvent.key` names) or one character. */
export const Key = Schema.Struct({
  type: Schema.Literal("key"),
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  modifiers: optional(Schema.Array(Schema.Literals(["shift", "control", "alt", "meta"]))),
})

/** Text inserted at the focus. Adapters must never log it: it may be a password. */
export const Text = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String.check(Schema.isMaxLength(10_000)),
})

/** Hardware or system buttons; adapters ignore the ones their kind does not have. */
export const Button = Schema.Struct({
  type: Schema.Literal("button"),
  button: Schema.Literals([
    "home",
    "back",
    "recents",
    "lock",
    "volume-up",
    "volume-down",
    "rotate-left",
    "rotate-right",
    "app-switcher",
  ]),
})

/** Browser navigation (Chrome). `tab` follows another tab: `target` is a `tabs[].id` from the viewer's `meta`. */
export const Navigate = Schema.Struct({
  type: Schema.Literal("navigate"),
  action: Schema.Literals(["url", "back", "forward", "reload", "tab"]),
  url: optional(Schema.String.check(Schema.isMaxLength(4_000))),
  target: optional(Schema.String.check(Schema.isMaxLength(200))),
})

/** What a page's login asks for. */
export const LoginField = Schema.Literals(["username", "password", "code"])
export type LoginField = typeof LoginField.Type

/** One line without control characters: a login never presses a key or leaves its field. */
const Credential = (limit: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limit), Schema.isPattern(/^[^\p{Cc}\u2028\u2029]+$/u))

/**
 * A login Alexandre confirmed in the app (Chrome), typed in the fields of `meta.login` and not sent. `target` and
 * `origin` are the tab and the site he saw: if the page moved on, nothing is typed. The viewer in control gets a
 * `login` message with the same `id`. Never log or echo the values.
 */
export const Login = Schema.Struct({
  type: Schema.Literal("login"),
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  target: Schema.String.check(Schema.isMaxLength(200)),
  origin: Schema.String.check(Schema.isMaxLength(2_000)),
  username: optional(Credential(512)),
  password: optional(Credential(512)),
  code: optional(Credential(64)),
})
/** `changed`: the page no longer asks for it there and nothing was typed. `failed`: it may be partly typed. */
export type LoginResult = "filled" | "changed" | "failed"

/**
 * The answer to the passkey request in `meta.passkey` (Chrome): `decline` makes the site offer its other ways in;
 * `approve` also brings the tab to the front of the Mac's Chrome, where the passkey is, for the site to ask again.
 */
export const Passkey = Schema.Struct({
  type: Schema.Literal("passkey"),
  id: Schema.String.check(Schema.isMaxLength(64)),
  action: Schema.Literals(["decline", "approve"]),
})

export const Input = Schema.Union([Touch, Scroll, Key, Text, Button, Navigate, Login, Passkey]).annotate({
  identifier: "ResourceProtocol.Input",
})
export type Input = typeof Input.Type

/**
 * Stream quality a viewer asks for. `standard` keeps the adapter's full detail; `economy` trades resolution, JPEG
 * quality and frame rate for bytes (the iPhone picks it on cellular or Low Data Mode). The shared stream follows the
 * most demanding viewer.
 */
export const Profile = Schema.Literals(["standard", "economy"])
export type Profile = typeof Profile.Type

/**
 * Client → server text messages on `/stream`. Inputs need a control ticket. `ack` reports how many frames this
 * connection has received so far; once a viewer acknowledges, the server keeps at most `maxFramesInFlight` frames on
 * the way to it and holds back only the newest one. `profile` asks for a stream quality. `auth` swaps the socket's
 * ticket in place (a control ticket after taking control), so the stream is not torn down. Clients send these only
 * after the server's `features` lists them. `seq` numbers an `input` so the server can say which frame shows it
 * (`echo`). `keyframe` asks for the video again from a frame that stands by itself, when the client could not decode it;
 * clients send it only on an `h264` stream, which they get by opening `/stream` with `formats=h264`.
 */
export const ClientMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ping"), t: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("input"),
    events: Schema.Array(Input).check(Schema.isMaxLength(64)),
    seq: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({ type: Schema.Literal("ack"), n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  Schema.Struct({ type: Schema.Literal("profile"), value: Profile }),
  Schema.Struct({ type: Schema.Literal("keyframe") }),
  Schema.Struct({ type: Schema.Literal("auth"), ticket: Schema.String.check(Schema.isMaxLength(2_000)) }),
])
export type ClientMessage = typeof ClientMessage.Type

export const FrameFormat = Schema.Literals(["jpeg", "png", "h264"])
export type FrameFormat = typeof FrameFormat.Type

export interface Hello {
  readonly type: "hello"
  readonly format: FrameFormat
  /** Source pixel size of the frames. */
  readonly width: number
  readonly height: number
  /** Points per pixel hint for the viewer (for example 1/3 for a 3x simulator). */
  readonly scale?: number
  /** H.264 only: the decoder configuration (avcC), base64. Each frame is one access unit of length-prefixed NAL units. */
  readonly codec?: string
}

/** Unacknowledged pictures the server lets travel to an acknowledging viewer. */
export const maxFramesInFlight = 3
/**
 * The same for H.264: a third of a second or so. Its frames are small and none can be skipped, so the limit only has to
 * tell a slow network from the round trip of the acknowledgement.
 */
export const maxVideoFramesInFlight = 12

/**
 * Server → client text messages on `/stream`. Binary messages are frames (see `encodeFrame`). `features` comes first and
 * tells clients which optional messages this server understands; older ones never send it. `error` messages include
 * `input_failed` (an input could not be applied; the event itself is never echoed), `input_overflow`,
 * `invalid_ticket` and (rev. 2026-11-07) `not_allowed` (the resource's `capabilities` refuse that input); a stream
 * that fails ends with `error` carrying the adapter's message. `end` reasons: `ended`, and for a browse handoff's
 * resource `handoff_completed`, `handoff_timeout`, `handoff_cancelled`, `handoff_failed` (`Resources.handoffEndReasons`).
 */
export type ServerMessage =
  | {
      readonly type: "features"
      readonly ack: boolean
      readonly auth: boolean
      readonly profiles: readonly Profile[]
      /** `input` takes a `seq`, answered with `echo`. */
      readonly echo: boolean
    }
  | Hello
  /** Something the viewer should show discreetly, from the adapter (for example that the browser would not capture the tab). */
  | { readonly type: "notice"; readonly message: string }
  /**
   * Every few seconds while streaming: this viewer's delivery counters (frames and bytes sent, held-back frames
   * replaced by newer ones, frames dropped, frames in flight) and, when the adapter reports capture times, the
   * capture → server age of the last interval. `hub` is the server clock, for the client's clock offset.
   */
  | {
      readonly type: "stats"
      readonly hub: number
      readonly capture?: { readonly p50: number; readonly p95: number }
      readonly frames: number
      readonly bytes: number
      readonly replaced: number
      readonly dropped: number
      readonly inFlight?: number
      /** Inputs the resource applied since this stream started; moves merged while they waited count once. */
      readonly applied: number
    }
  /**
   * Comes right before the first frame captured after the input numbered `seq` was applied, so the client measures
   * touch → screen with its own clock. Only the newest input waiting for a frame is told.
   */
  | { readonly type: "echo"; readonly seq: number }
  | { readonly type: "pong"; readonly t: number; readonly hub: number }
  | { readonly type: "control"; readonly holder: "user" | null; readonly expiresAt?: number; readonly mine: boolean }
  | { readonly type: "meta"; readonly value: Record<string, unknown> }
  /** To the viewer in control: how its `login` input with this `id` went. */
  | { readonly type: "login"; readonly id: string; readonly result: LoginResult }
  | { readonly type: "error"; readonly message: string }
  /**
   * The stream ended and the socket closes. `kept: true` (rev. 2026-11-09): only a browse handoff ended, its resource
   * stays and a new ticket opens it again.
   */
  | { readonly type: "end"; readonly reason: string; readonly kept?: boolean }

export const frameHeaderBytes = 10
export const frameVersion = 1

/** Binary frame: u8 version (1), u8 flags (bit 0 = keyframe), f64 big-endian capture time (epoch ms), payload. */
export function encodeFrame(payload: Uint8Array, capturedAt: number, keyframe: boolean) {
  const frame = new Uint8Array(frameHeaderBytes + payload.byteLength)
  const view = new DataView(frame.buffer)
  view.setUint8(0, frameVersion)
  view.setUint8(1, keyframe ? 1 : 0)
  view.setFloat64(2, capturedAt)
  frame.set(payload, frameHeaderBytes)
  return frame
}

export function decodeFrame(frame: Uint8Array) {
  if (frame.byteLength < frameHeaderBytes) return undefined
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  if (view.getUint8(0) !== frameVersion) return undefined
  return {
    keyframe: (view.getUint8(1) & 1) === 1,
    capturedAt: view.getFloat64(2),
    payload: frame.subarray(frameHeaderBytes),
  }
}

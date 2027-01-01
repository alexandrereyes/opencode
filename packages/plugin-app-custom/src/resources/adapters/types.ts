import type { Hello, Input, LoginResult, Profile } from "../protocol.js"
import type { Resources } from "../rpc.js"
import type { BrowseTab } from "./browse-relay.js"

/** Registry entry as the broker stores it. `Resource` (the RPC shape) is derived from it plus control and time. */
export interface Entry {
  readonly id: string
  readonly kind: Resources.Kind
  /** A rig device's label; the broker derives a browse resource's from `meta`. */
  readonly name?: string
  readonly purpose?: string
  readonly owner?: Resources.Owner
  readonly meta: Resources.Meta
  readonly status: "running" | "stopped" | "gone"
  readonly discoveredAt: number
  readonly lastUsedAt: number
  readonly updatedAt: number
  /** The agents' latest calls that used it, oldest first (`Resources.limits.activityKept`). */
  readonly activity?: readonly StoredActivity[]
  /**
   * What the viewer may offer (`Resources.Capabilities`): a browse handoff's locks (`Resources.handoffCapabilities`)
   * while it waits (never persisted), or whether a rig device can be controlled.
   */
  readonly capabilities?: Resources.Capabilities
  /** The browse handoff that waits on this resource's tab (`browse-handoff-remoto.md`). Never persisted. */
  readonly handoff?: Resources.Handoff
  /** A browse resource's machine (`Resources.Resource.machine`), computed by the broker. Never persisted. */
  readonly machine?: string
  /**
   * rev. 2026-11-22 (browse 0.1.5): a browse resource's tabs, the ones its session's calls named or opened and the
   * popups those opened; each tab is one resource's at a time. Persisted; not in `Resources.Resource`.
   */
  readonly tabs?: readonly BrowseTab[]
  /** The rig's machine that runs the device (`Resources.Resource.node`). */
  readonly node?: string
  /** What the rig says of its device now; present on rig devices only. */
  readonly rig?: { readonly state: "agent" | "live"; readonly live: Resources.Resource["live"] }
}

/** One agent call that used a resource; `call` is its tool call, open until it ends. */
export interface StoredActivity {
  readonly call: string
  readonly command: string
  readonly at: number
  readonly sessionID?: string
  readonly agent?: string
  readonly endedAt?: number
}

export interface Probe {
  readonly status: Entry["status"]
  /** Refreshed metadata (for example the URL the tab now shows); merged over the stored one. */
  readonly meta?: Resources.Meta
  /** A browse resource's tabs as the relay lists them now (closed ones gone, popups added); absent leaves them. */
  readonly tabs?: readonly BrowseTab[]
}

export interface Image {
  readonly mime: "image/jpeg" | "image/png"
  readonly data: Uint8Array<ArrayBuffer>
  readonly width?: number
  readonly height?: number
}

/** Where a live stream writes. The broker fans it out to every viewer and caches `hello` and the last keyframe. */
export interface StreamSink {
  hello(hello: Omit<Hello, "type">): void
  /** One frame payload in the `hello` format. JPEG/PNG frames are always keyframes. */
  frame(payload: Uint8Array, options?: { readonly keyframe?: boolean; readonly capturedAt?: number }): void
  /** One frame already encoded as viewers receive it (`ResourceProtocol.encodeFrame`), passed on as is. */
  encoded?(frame: Uint8Array): void
  /**
   * Kind-specific state for the viewer, for example `{ url, title }` for a browser. `rotation` (clockwise degrees) is
   * reserved for the turn the viewer must still apply to show frames upright (the iOS Simulator streams its portrait
   * framebuffer); a device's own orientation, when frames already arrive upright, goes in `orientation`.
   */
  meta(value: Record<string, unknown>): void
  /** The quality the viewers currently ask for (`standard` when none says otherwise); read it per frame. */
  profile?(): Profile
  /** Calls `listener` whenever `profile()` changes, for streams that nothing asks per frame. One listener. */
  onProfile?(listener: (profile: Profile) => void): void
  /** `h264` while every viewer can show it; a source without video goes on with pictures. */
  format?(): "jpeg" | "h264"
  /** Calls `listener` whenever `format()` changes. One listener. */
  onFormat?(listener: (format: "jpeg" | "h264") => void): void
  /**
   * Calls `listener` when a viewer needs a video frame that stands by itself: it joined, could not decode, or (`behind`)
   * lost frames its network had no room for. One listener.
   */
  onKeyframe?(listener: (behind: boolean) => void): void
  /** Shows the viewers a short, discreet message. Never secrets. */
  notice?(message: string): void
  /**
   * Whether some viewer can take another frame now: it is within its byte budget and, if it acknowledges frames
   * (`ack`), has fewer than `maxFramesInFlight` unacknowledged. Streams pace themselves with `ready`/`whenReady`
   * instead of producing frames nobody can receive; without viewers (the linger) it holds, unless the adapter is
   * `paced`.
   */
  ready?(): boolean
  /** Resolves as soon as `ready()` holds (at once if it already does), or when `signal` aborts. */
  whenReady?(signal?: AbortSignal): Promise<void>
}

/**
 * What reaches a source's resources; the broker calls it, nothing else does.
 *
 * - `probe` runs every few seconds for the known entries; without it the source itself says what exists.
 * - `snapshot` returns the current screen, at full size or already at `maxWidth`; the broker resizes and caches it.
 * - `stream` runs while at least one viewer is connected and must return (or throw) when `signal` aborts. The broker
 *   starts it once per resource and shares it.
 * - `input` applies one event; the broker only calls it while Alexandre holds control with a matching ticket.
 *   Never log `text` events.
 */
export interface Adapter {
  readonly kind?: Resources.Kind
  /** How long a stream outlives its last viewer (`lingerMs` of the broker by default). */
  readonly lingerMs?: number
  /** The stream waits (`ready`) while nobody watches it, instead of running on through the linger. */
  readonly paced?: boolean
  probe?(entries: readonly Entry[]): Promise<ReadonlyMap<string, Probe>>
  snapshot(entry: Entry, maxWidth?: number): Promise<Image>
  stream(entry: Entry, sink: StreamSink, signal: AbortSignal): Promise<void>
  /** Resolves once applied; a device's, with the time then on the clock of its frames' `capturedAt`, if it says. */
  input(entry: Entry, event: Input): Promise<number | void>
  /**
   * How many inputs may be on their way at once (1 by default): more only when the adapter applies them in the order it
   * was called, without waiting for the one before.
   */
  readonly inputWindow?: number
  /** Types a `login`, which never goes through `input`: without this, a resource takes none. Never rejects with a value. */
  login?(entry: Entry, event: Extract<Input, { type: "login" }>): Promise<LoginResult>
  /**
   * Completes a registration's metadata before the broker matches it: browse's integer for the tab `targetID` names by
   * integer or chosen id, which must be open.
   */
  identify?(meta: Resources.Meta): Promise<Resources.Meta>
  /**
   * Alexandre's control ended (returned, expired, or with its handoff): undo viewer-only behavior and empty the secrets
   * he left in the page. The agents stay out until it resolves.
   */
  released?(entry: Entry): Promise<void>
  /** The resource left the registry: close what the adapter keeps open for it. */
  forget?(entry: Entry): Promise<void>
  /**
   * The entry's followed target, tabs or capabilities changed while it may be streaming (a browse handoff started, the
   * session moved to another tab or gained or lost one): follow the new target and apply the new locks without ending
   * the stream.
   */
  update?(entry: Entry): Promise<void>
}

import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Server, ServerWebSocket } from "bun"
import { optional } from "@opencode/schema/schema"
import { Option, Schema } from "effect"
import { BrowseTab, tabNumber } from "./adapters/browse-relay.js"
import { heldTabs, makeBrowseAdapter } from "./adapters/chrome-browse.js"
import { makeRigAdapter } from "./adapters/rig-view.js"
import type { Adapter, Entry, Image, Probe, StoredActivity, StreamSink } from "./adapters/types.js"
import { makeCompanion, type Companion, type CompanionData } from "./companion.js"
import { makeInputQueue } from "./hub/input-queue.js"
import { directSettings, remoteControl, type RemoteControl } from "./hub/remote.js"
import { sign, verify } from "./hub/ticket.js"
import { jpeg, size } from "./image.js"
import type { Lock } from "./lock.js"
import { makeMachine } from "./machine.js"
import { ResourceProtocol } from "./protocol.js"
import { rigCommand, rigEnabled, rigPrefix, rigSource, type RigDevice, type RigSource } from "./rig.js"
import { Resources } from "./rpc.js"

type Reason = (typeof Resources.Unavailable.Type)["reason"]

/** Why the broker refused, as `custom.resources` answers it. */
export class BrokerError extends Error {
  constructor(
    readonly reason: Reason,
    message: string,
  ) {
    super(message)
  }
}

/**
 * Any failure of a broker call as a `BrokerError`. By shape, not class: the plugin loader evaluates this module again
 * for every Location, and the shared broker's errors come from the first one's class.
 */
export function brokerError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  const reason = typeof error === "object" && error !== null && "reason" in error ? error.reason : undefined
  const known = Resources.Unavailable.fields.reason.literals.find((item) => item === reason)
  return new BrokerError(known ?? "failed", message)
}

export interface BrokerOptions {
  /** Alexandre's Chrome, through browse's relay. */
  readonly browse: Adapter
  /** The Chrome extension that hears of passkey requests, which connects to this server's `/companion`. */
  readonly companion?: Companion
  /** The rig's devices; without it only the browser's resources exist. */
  readonly rig?: { readonly source: RigSource; readonly adapter: Adapter }
  /**
   * The devices of this machine on a server that is not the hub: never listed, only streamed (`direct`) to who already
   * has them from the hub, which decides who controls them.
   */
  readonly direct?: { readonly source: RigSource; readonly adapter: Adapter; readonly control: RemoteControl }
  /** Where the browse resources outlive a restart of the server; omitted keeps them in memory only. */
  readonly file?: string
  readonly now?: () => number
  readonly probeMs?: number
  /** How often a taken port is tried again (`start`). */
  readonly portRetryMs?: number
  /** `handoff.machine` for a browse relay at `cdp` (`machine.ts` `makeMachine`). */
  readonly machine?: (cdp: string | undefined) => Promise<string | undefined>
}

/** A use of a session's browse resource. */
export interface Upsert {
  readonly kind: "chrome"
  readonly meta: Resources.ChromeMeta & { readonly browse: string }
  readonly purpose?: string
  readonly owner?: Resources.Owner
  /** Marks an agent use now (state `agent`). */
  readonly used?: boolean
  /** The call that used it. `running` keeps the resource `agent` until the same call comes back with `running: false`. */
  readonly activity?: { readonly call: string; readonly command: string; readonly running: boolean }
  /** A browse handoff's locks and the handoff itself, whose `machine` the broker fills. */
  readonly capabilities?: Resources.Capabilities
  readonly handoff?: Resources.Handoff
}

export type HandoffEndReason = (typeof Resources.handoffEndReasons)[keyof typeof Resources.handoffEndReasons]

export type BrokerEvent =
  | { readonly type: "changed"; readonly ids: readonly string[] }
  | {
      readonly type: "released"
      readonly id: string
      readonly kind: Resources.Kind
      readonly label: string
      readonly owner?: Resources.Owner
      readonly reason: "returned" | "expired"
    }

const StoredEntry = Schema.Struct({
  id: Schema.String,
  kind: Resources.Kind,
  purpose: optional(Schema.String),
  owner: optional(Resources.Owner),
  meta: Resources.Meta,
  status: Schema.Literals(["running", "stopped", "gone"]),
  discoveredAt: Schema.Number,
  lastUsedAt: Schema.Number,
  updatedAt: Schema.Number,
  activity: optional(
    Schema.Array(
      Schema.Struct({
        call: Schema.String,
        command: Schema.String,
        at: Schema.Number,
        sessionID: optional(Schema.String),
        agent: optional(Schema.String),
        endedAt: optional(Schema.Number),
      }),
    ),
  ),
  tabs: optional(Schema.Array(BrowseTab)),
})
const decodeStored = Schema.decodeUnknownOption(Schema.Array(StoredEntry))
const decodeClient = Schema.decodeUnknownOption(Schema.fromJsonString(ResourceProtocol.ClientMessage))
const decodeInputs = Schema.decodeUnknownOption(
  Schema.Struct({ events: Schema.Array(ResourceProtocol.Input).check(Schema.isMaxLength(64)) }),
)

type ViewerData = {
  readonly id: string
  readonly capability: Resources.Capability
  readonly lock?: string
  readonly video: boolean
}
/** The sockets of this server: a viewer's stream, or the Chrome companion's (`companion.ts`). */
type SocketData = ViewerData | CompanionData
const isCompanion = (socket: ServerWebSocket<SocketData>): socket is ServerWebSocket<CompanionData> =>
  "companion" in socket.data
const isViewer = (socket: ServerWebSocket<SocketData>): socket is ServerWebSocket<ViewerData> => "id" in socket.data

type Frame = {
  readonly encoded: Uint8Array
  readonly payload: Uint8Array
  readonly keyframe: boolean
  /** Its number in the stream. */
  readonly index: number
  readonly capturedAt?: number
}

/** Per-viewer stream counters, for `stats` messages and measurements. */
type ViewerStats = { frames: number; bytes: number; replaced: number; dropped: number }

interface Viewer {
  /** Updated in place when the client upgrades its socket with a control ticket (`auth`). */
  lock?: string
  capability: Resources.Capability
  live?: Live
  /** It can show H.264 (`formats=h264`). */
  readonly video: boolean
  /** Video frames mean nothing to it until the next keyframe. */
  waitingKeyframe: boolean
  /** It lost video its network had no room for. */
  behind?: boolean
  /** Newest image frame that did not fit yet; sent as soon as the viewer catches up, replaced by newer ones. */
  pending?: Frame
  retry?: ReturnType<typeof setTimeout>
  /** Frames sent on this connection and, once the client acknowledges, how many it has received. */
  sent: number
  acked?: number
  profile: ResourceProtocol.Profile
  /** The newest numbered input applied and not yet seen in a frame: when it was applied, and the last frame before. */
  echo?: { readonly seq: number; readonly at?: number; readonly after: number }
  readonly stats: ViewerStats
  text(message: ResourceProtocol.ServerMessage): void
  frame(frame: Frame): void
  buffered(): number
  close(): void
}

interface Live {
  readonly controller: AbortController
  readonly viewers: Set<Viewer>
  hello?: ResourceProtocol.Hello
  /** Latest `meta`, replayed to viewers that join later (an iOS Simulator's rotation). */
  meta?: Record<string, unknown>
  keyframe?: Frame
  /** Frames received and inputs applied since it started. */
  frames: number
  applied: number
  /** Capture → server ages (ms) since the last `stats`, for frames whose adapter reported `capturedAt`. */
  readonly captures: number[]
  /** Adapters waiting in `whenReady`. */
  readonly waiters: Set<() => void>
  /** The profile the stream was last asked for, and who wants to hear of another (`StreamSink.onProfile`). */
  profile: ResourceProtocol.Profile
  profiled?: (profile: ResourceProtocol.Profile) => void
  /** The same for `StreamSink.format`, and who gives keyframes. */
  format: "jpeg" | "h264"
  formatted?: (format: "jpeg" | "h264") => void
  keyframed?: (behind: boolean) => void
  /** Nobody watching holds the stream back (`Adapter.paced`). */
  readonly paced: boolean
  linger?: ReturnType<typeof setTimeout>
  ticker?: ReturnType<typeof setInterval>
}

/**
 * Bytes a viewer may have waiting in its connection before the broker holds frames back. Images keep only the newest
 * held-back frame and send it once the viewer drains, so a slow viewer sees the latest screen a little late instead of
 * an ever older one; this budget (a few JPEG frames) bounds that lateness for clients that do not acknowledge.
 * H.264 cannot skip frames, so it keeps the larger budget and resumes at the next keyframe.
 */
const maxBufferedImages = 512 * 1024
const maxBufferedVideo = 2 * 1024 * 1024
const retryMs = 30
const lingerMs = 5_000
const snapshotMs = 1_500
const statsMs = 2_000
const mjpegRepeatMs = 100
const stoppedRetentionMs = 7 * 24 * 3_600_000
const portRetryMs = 5_000
/** The longest agents wait for a resource Alexandre gave back to be cleared of his secrets. */
const clearMs = 12_000

/**
 * The session resources of this server (`docs/resources.md`): the rig's devices and the sessions' browser tabs, with
 * Alexandre's control locks, tickets and the shared live streams. One per server process (`sharedBroker`), whatever
 * Location asks. `listen` serves viewers on loopback; every request needs a ticket.
 */
export function createBroker(options: BrokerOptions) {
  const now = options.now ?? Date.now
  const machine = options.machine ?? makeMachine()
  const secret = randomBytes(32).toString("base64url")
  const entries = new Map<string, Entry>()
  const locks = new Map<string, { token: string; since: number; expiresAt: number }>()
  /** Resources Alexandre gave back whose adapter still empties what he typed: agents wait (`locks`). */
  const clearing = new Map<string, { expiresAt: number }>()
  /** How the last login went, by the control that asked: a viewer whose socket dropped meanwhile hears it on its next. */
  const logins = new Map<string, { readonly token: string; readonly message: ResourceProtocol.ServerMessage }>()
  const lives = new Map<string, Live>()
  const snapshots = new Map<string, { at: number; maxWidth?: number; image: Promise<Image> }>()
  const queues = new Map<string, ReturnType<typeof makeInputQueue>>()
  const pending: BrokerEvent[] = []
  const listeners = new Set<(event: BrokerEvent) => void>()
  let writing: ReturnType<typeof setTimeout> | undefined
  let probes = Promise.resolve()
  let probing = 0

  const devicesOf = options.rig ?? options.direct
  const adapterOf = (entry: Entry) => (entry.rig && devicesOf ? devicesOf.adapter : options.browse)
  /** A device only the direct path knows: everything else about it is the hub's. */
  const unlisted = (entry: Entry) => entry.rig !== undefined && options.rig === undefined
  const renewals = new Map<string, number>()

  const load = async () => {
    if (!options.file) return
    const stored = await Bun.file(options.file)
      .json()
      .catch(() => [])
    // Only browse resources are kept; a file from before the rig may hold simulators and emulators too.
    Option.getOrElse(decodeStored(stored), () => [])
      .filter((entry) => browseOf(entry) !== undefined && !entries.has(entry.id))
      .forEach((entry) => entries.set(entry.id, entry))
  }

  const persist = () => {
    const file = options.file
    if (!file || writing) return
    writing = setTimeout(() => {
      writing = undefined
      const temporary = `${file}.${process.pid}.tmp`
      // A browse handoff never outlasts this server: its locks and machine stay in memory.
      const kept = [...entries.values()]
        .filter((entry) => browseOf(entry) !== undefined)
        .map(({ handoff: _, capabilities: __, machine: ___, ...entry }) => entry)
      void Bun.write(temporary, JSON.stringify(kept), { mode: 0o600 })
        .then(() => fs.rename(temporary, file))
        .catch((error) => console.error("resources: could not persist the registry", error))
    }, 300)
    writing.unref()
  }

  /** Each event goes to exactly one listener (one Location's plugin relays it); without any it waits for the first. */
  const emit = (event: BrokerEvent) => {
    const [listener] = listeners
    if (listener) return listener(event)
    const merged = event.type === "changed" ? pending.find((item) => item.type === "changed") : undefined
    if (merged && event.type === "changed" && merged.type === "changed")
      pending.splice(pending.indexOf(merged), 1, { type: "changed", ids: [...new Set([...merged.ids, ...event.ids])] })
    else pending.push(event)
  }

  const listen = (listener: (event: BrokerEvent) => void) => {
    listeners.add(listener)
    pending.splice(0).forEach(listener)
    return () => void listeners.delete(listener)
  }

  const changed = (...ids: string[]) => {
    const listed = ids.filter((id) => !id.startsWith(rigPrefix) || options.rig)
    if (listed.length > 0) emit({ type: "changed", ids: listed })
  }

  const view = (entry: Entry): Resources.Resource => {
    const lock = locks.get(entry.id)
    const capabilities = capabilitiesOf(entry)
    const at = now()
    const open = (item: StoredActivity) => item.endedAt === undefined && at - item.at < Resources.limits.activityOpenMs
    const activity = recent(entry.activity ?? [], at)
    const used = () =>
      at - entry.lastUsedAt < Resources.limits.agentRecentMs || activity.some(open)
        ? "agent"
        : at - entry.lastUsedAt < Resources.limits.liveRecentMs
          ? "live"
          : "idle"
    return {
      id: entry.id,
      kind: entry.kind,
      label: label(entry),
      ...(entry.purpose ? { purpose: entry.purpose } : {}),
      ...(entry.owner ? { owner: entry.owner } : {}),
      state: lock ? "user" : entry.status !== "running" ? entry.status : (entry.rig?.state ?? used()),
      ...(lock ? { control: { holder: "user" as const, since: lock.since, expiresAt: lock.expiresAt } } : {}),
      meta: entry.meta,
      discoveredAt: entry.discoveredAt,
      lastUsedAt: entry.lastUsedAt,
      updatedAt: entry.updatedAt,
      live: entry.rig?.live ?? { stream: true, input: true },
      ...(activity.length
        ? {
            activity: activity.toReversed().map((item) => ({
              at: item.at,
              command: item.command,
              ...(item.sessionID ? { sessionID: item.sessionID } : {}),
              ...(item.agent ? { agent: item.agent } : {}),
              ...(open(item) ? { running: true } : {}),
            })),
          }
        : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(entry.handoff ? { handoff: entry.handoff } : {}),
      ...(entry.machine ? { machine: entry.machine } : {}),
      ...(entry.node ? { node: entry.node } : {}),
    }
  }

  /** A session's browse resource: the handoff's locks while one waits, else `browseCapabilities`. */
  const capabilitiesOf = (entry: Entry): Resources.Capabilities | undefined =>
    entry.capabilities ?? (browseOf(entry) ? Resources.browseCapabilities : undefined)

  const found = (id: string) => {
    const entry = entries.get(id)
    if (!entry) throw new BrokerError("not_found", "Resource not found")
    return entry
  }

  const listed = (id: string) => {
    const entry = found(id)
    if (unlisted(entry)) throw new BrokerError("not_found", "Resource not found")
    return entry
  }

  const register = (input: Upsert, meta: Resources.ChromeMeta, machineID?: string) => {
    const at = now()
    const id = idFor(input.meta.browse)
    const existing = entries.get(id)
    // While a browse handoff waits, an agent's call never moves its resource off the handoff's tab.
    const next = existing?.handoff && !input.handoff ? untargeted(meta) : meta
    const claimed = claimTab(id, meta, input.handoff !== undefined)
    const held = existing ? heldTabs(existing) : []
    const tabs =
      claimed === undefined || held.some((item) => item.tab === claimed) ? existing?.tabs : [...held, { tab: claimed }]
    const purpose = input.purpose ?? existing?.purpose
    const owner = input.owner ?? existing?.owner
    const capabilities = input.capabilities ?? existing?.capabilities
    const handoff = input.handoff ?? existing?.handoff
    const runsOn = machineID ?? existing?.machine
    const entry: Entry = {
      id,
      kind: "chrome",
      ...(purpose ? { purpose } : {}),
      ...(owner ? { owner } : {}),
      meta: existing ? mergeMeta(existing.meta, next) : meta,
      status: "running",
      discoveredAt: existing?.discoveredAt ?? at,
      lastUsedAt: input.used || !existing ? at : existing.lastUsedAt,
      updatedAt: at,
      ...(input.activity || existing?.activity
        ? { activity: record(existing?.activity ?? [], input.activity, input.owner, at) }
        : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(handoff ? { handoff } : {}),
      ...(runsOn ? { machine: runsOn } : {}),
      ...(tabs ? { tabs } : {}),
    }
    entries.set(id, entry)
    persist()
    changed(id)
    void probe()
    // A stream that follows another tab, shows other tabs, or lacks the handoff's locks switches without ending.
    if (
      existing &&
      lives.has(id) &&
      (chromeOf(existing)?.targetID !== chromeOf(entry)?.targetID ||
        JSON.stringify(existing.tabs) !== JSON.stringify(entry.tabs) ||
        JSON.stringify(capabilitiesOf(existing)) !== JSON.stringify(capabilitiesOf(entry)))
    )
      void options.browse.update?.(entry).catch(() => undefined)
    return view(entry)
  }

  /**
   * rev. 2026-11-22 (browse 0.1.5, where every agent sees every tab): the tab a browse registration names
   * (`meta.targetID`, browse's integer by now) is its session's and leaves every other resource: a tab belongs to one
   * resource at a time, the one whose session used it last. A tab a handoff waits on stays with it, unless another
   * handoff takes it (browse cancels the first). Returns the tab, or nothing to claim.
   */
  const claimTab = (id: string, meta: Resources.ChromeMeta, handoff: boolean) => {
    const tab = tabNumber(meta.targetID)
    if (tab === undefined) return undefined
    const others = [...entries.values()].filter((other) => other.id !== id && browseOf(other) !== undefined)
    if (!handoff && others.some((other) => other.handoff && tabNumber(chromeOf(other)?.targetID) === tab))
      return undefined
    others
      .filter((other) => heldTabs(other).some((item) => item.tab === tab))
      .forEach((other) => {
        const next: Entry = { ...other, tabs: heldTabs(other).filter((item) => item.tab !== tab), updatedAt: now() }
        entries.set(other.id, next)
        changed(other.id)
        if (lives.has(other.id)) void options.browse.update?.(next).catch(() => undefined)
      })
    return tab
  }

  /**
   * Registers a use of a session's browse resource. A chosen tab id (`work-mail`) is followed as browse's integer for
   * it; one the relay does not list leaves the resource on its tab. A handoff's registration needs its tab: without it
   * (the relay does not list it) the call fails and the handoff gets no resource.
   */
  const upsert = async (input: Upsert) => {
    const chosen = input.meta.targetID !== undefined && tabNumber(input.meta.targetID) === undefined
    const identified = input.handoff
      ? await identify(input.meta)
      : chosen
        ? await identify(input.meta).catch(() => untargeted(input.meta))
        : input.meta
    if (input.handoff && !identified.targetID) throw new Error("The handoff's tab was not found")
    // Where its Chrome runs, for "Abrir no Chrome".
    const id = await machine(identified.cdp).catch(() => undefined)
    if (!input.handoff) return register(input, identified, id)
    const { machine: _, ...handoff } = input.handoff
    const existing = entries.get(idFor(input.meta.browse))
    // The handoff's message is the purpose while it waits; the session's own comes back when it ends.
    if (existing && !existing.handoff) purposes.set(existing.id, existing.purpose)
    return register({ ...input, handoff: { ...handoff, ...(id ? { machine: id } : {}) } }, identified, id)
  }
  const purposes = new Map<string, string | undefined>()

  const identify = async (meta: Resources.ChromeMeta) => {
    const identified = (await options.browse.identify?.(meta)) ?? meta
    return identified.kind === "chrome" ? identified : meta
  }

  /**
   * The rig's devices now. One that is gone goes at once: its viewers get `end`, its control ends without a notice (no
   * device is left to look at again) and its process stops.
   */
  const devices = (list: readonly RigDevice[]) => {
    const at = now()
    const listed = new Set(list.map((item) => item.id))
    const ended = [...entries.values()].filter((entry) => entry.rig && !listed.has(entry.id))
    ended.forEach((entry) => {
      entries.delete(entry.id)
      snapshots.delete(entry.id)
      locks.delete(entry.id)
      void queues.get(entry.id)?.reset()
      queues.delete(entry.id)
      endViewers(entry.id, { type: "end", reason: "ended" })
      void adapterOf(entry)
        .forget?.(entry)
        .catch(() => undefined)
    })
    const updated = list.flatMap((item) => {
      const existing = entries.get(item.id)
      if (existing) {
        const { status: _, discoveredAt, lastUsedAt: ___, updatedAt: ____, ...rest } = existing
        if (JSON.stringify(rest) === JSON.stringify(item)) return []
        entries.set(item.id, { ...item, status: "running", discoveredAt, lastUsedAt: at, updatedAt: at })
        return [item.id]
      }
      entries.set(item.id, { ...item, status: "running", discoveredAt: at, lastUsedAt: at, updatedAt: at })
      return [item.id]
    })
    const ids = [...ended.map((entry) => entry.id), ...updated]
    changed(...ids)
  }

  /** Tells every viewer of a stream that it ended, closes them and stops the stream. */
  const endViewers = (id: string, message: ResourceProtocol.ServerMessage) => {
    const live = lives.get(id)
    if (!live) return
    lives.delete(id)
    clearInterval(live.ticker)
    clearTimeout(live.linger)
    live.viewers.forEach((viewer) => {
      viewer.text(message)
      viewer.close()
    })
    live.controller.abort()
  }

  const remove = (id: string) => {
    const entry = listed(id)
    if (entry.rig) throw new BrokerError("unsupported", "The rig owns this device; give it back with rig release")
    drop(entry)
  }

  const drop = (entry: Entry) => {
    const id = entry.id
    lives.get(id)?.controller.abort()
    if (locks.has(id)) void release(id, "returned").then(() => queues.delete(id))
    entries.delete(id)
    snapshots.delete(id)
    void options.browse.forget?.(entry).catch(() => undefined)
    persist()
    changed(id)
  }

  /**
   * Ends a browse handoff on its resource (`browse-handoff-remoto.md`, Lifecycle): Alexandre's control stops at once,
   * without a hand-back notice; every viewer gets `end { reason, kept: true }` and is closed. The resource stays
   * (rev. 2026-11-09), without its handoff and locks. No `changed` event: the plugin announces the handoff's end first
   * and then the resources' (`announce`).
   */
  const finish = async (id: string, reason: HandoffEndReason) => {
    const entry = found(id)
    if (!entry.handoff) throw new BrokerError("not_found", "No handoff waits on this resource")
    const { handoff: _, capabilities: __, purpose: ___, ...rest } = entry
    const purpose = purposes.get(id)
    purposes.delete(id)
    entries.set(id, { ...rest, ...(purpose ? { purpose } : {}), updatedAt: now() })
    snapshots.delete(id)
    const cleared = clear(entry)
    locks.delete(id)
    await queues.get(id)?.reset()
    queues.delete(id)
    endViewers(id, { type: "end", reason, kept: true })
    // The agent's call ends next: nothing Alexandre typed in secret may still be in the page.
    await cleared
    // The next connection opens without the handoff's locks.
    void options.browse.forget?.(entry).catch(() => undefined)
    persist()
  }

  const broadcastControl = (id: string) => {
    const lock = locks.get(id)
    lives.get(id)?.viewers.forEach((viewer) =>
      viewer.text({
        type: "control",
        holder: lock ? "user" : null,
        ...(lock ? { expiresAt: lock.expiresAt } : {}),
        mine: lock !== undefined && viewer.lock === lock.token,
      }),
    )
  }

  /**
   * Once the input in flight finishes, the adapter undoes viewer-only behavior, such as the faster captures while
   * Alexandre controls a tab, and empties the secrets he left. Until then (`clearMs` at most) agents stay out.
   */
  const clear = (entry: Entry) => {
    logins.delete(entry.id)
    const mark = { expiresAt: now() + clearMs }
    clearing.set(entry.id, mark)
    const cleared = (async () => {
      await queues.get(entry.id)?.reset()
      await adapterOf(entry).released?.(entry)
    })().catch(() => undefined)
    return Promise.race([cleared, new Promise<void>((resolve) => setTimeout(resolve, clearMs).unref())]).finally(
      () => clearing.get(entry.id) === mark && clearing.delete(entry.id),
    )
  }

  /**
   * Ends Alexandre's control. New inputs are refused at once and pending ones are dropped; the input in flight
   * finishes and fingers still down are lifted before viewers and the session hear about the hand-back. The session
   * hears of it once the secrets he typed are gone from the page.
   */
  const release = async (id: string, reason: "returned" | "expired") => {
    const held = entries.get(id)
    if (!locks.delete(id)) return
    const cleared = held && clear(held)
    await queues.get(id)?.reset()
    broadcastControl(id)
    await cleared
    const entry = entries.get(id)
    if (entry && !unlisted(entry))
      emit({
        type: "released",
        id,
        kind: entry.kind,
        label: label(entry),
        ...(entry.owner ? { owner: entry.owner } : {}),
        reason,
      })
    changed(id)
  }

  const control = async (id: string, action: "take" | "renew" | "release") => {
    const entry = listed(id)
    const at = now()
    if (action === "release") {
      await release(id, "returned")
      return { resource: view(entry) }
    }
    if (entry.capabilities?.control === false)
      throw new BrokerError("unsupported", "A test runs on this device: it can only be watched")
    const current = locks.get(id)
    if (action === "renew" && !current) return { resource: view(entry) }
    const lock = {
      token: current?.token ?? randomUUID(),
      since: current?.since ?? at,
      expiresAt: at + Resources.limits.controlIdleMs,
    }
    locks.set(id, lock)
    if (!current) {
      broadcastControl(id)
      changed(id)
    }
    return { resource: view(entry), token: lock.token }
  }

  /** Keeps the hub's control going, and this one with it; ends this one if the hub's ended or is another by now. */
  const renewDirect = async (id: string) => {
    const at = now()
    renewals.set(id, at)
    const since = await options.direct!.control.renew(id)
    const lock = locks.get(id)
    if (lock && lock.since !== since) await release(id, "expired")
    if (since === undefined) return undefined
    const held = {
      token: locks.get(id)?.token ?? randomUUID(),
      since,
      expiresAt: at + Resources.limits.controlIdleMs - directSettings.marginMs,
    }
    return held
  }

  /**
   * The direct path to a device of this machine (`docs/resources.md`, "Direct path"): a ticket to watch it, one to
   * control it while the hub says Alexandre does, or the end of that control here, which comes before the hub's.
   */
  const direct = async (id: string, action: "view" | "take" | "release") => {
    const entry = found(id)
    if (!unlisted(entry)) throw new BrokerError("unsupported", "This server lists the resource itself")
    if (action === "release") {
      await release(id, "returned")
      return undefined
    }
    if (action === "view") return ticket(id, "view")
    const held = await renewDirect(id)
    if (!held) throw new BrokerError("failed", "The hub says Alexandre does not control this device")
    locks.set(id, held)
    broadcastControl(id)
    return ticket(id, "control")
  }

  /** The hub may end the control by itself, or another app may give it back: then it ends here too. */
  const checkDirect = () =>
    Promise.all(
      [...locks].map(async ([id, lock]) => {
        const since = await options.direct!.control.since(id).catch(() => lock.since)
        if (locks.get(id) === lock && since !== lock.since) await release(id, "expired")
      }),
    )

  /** Redeemed on the broker's own port, or through the server's proxy at the same path. */
  const ticket = (id: string, capability: Resources.Capability): Resources.Ticket => {
    found(id)
    const lock = locks.get(id)
    if (capability === "control" && !lock) throw new BrokerError("failed", "Alexandre does not control this resource")
    const expiresAt = now() + Resources.limits.ticketMs
    return {
      ticket: sign(secret, {
        r: id,
        c: capability,
        e: expiresAt,
        ...(capability === "control" ? { l: lock?.token } : {}),
      }),
      expiresAt,
      path: `/resources/${encodeURIComponent(id)}`,
      loopbackPort: server?.port ?? 0,
    }
  }

  const expire = () => {
    const at = now()
    return Promise.all(
      [...locks.entries()].filter(([, lock]) => lock.expiresAt <= at).map(([id]) => release(id, "expired")),
    )
  }

  // Serialized: an explicit probe after an upsert must observe the relay, not skip a periodic one in flight.
  const probe = () => {
    probing++
    probes = probes.then(() => probeNow()).finally(() => probing--)
    return probes
  }

  /** Only the browser is probed: the rig itself says what runs. */
  const probeNow = async () => {
    const at = now()
    const probed = [...entries.values()].filter((entry) => browseOf(entry) !== undefined)
    if (probed.length === 0) return
    const result = await (options.browse.probe?.(probed) ?? Promise.resolve(new Map<string, Probe>())).catch(
      (error: unknown) => {
        console.error("resources: browse probe failed", error)
        return new Map<string, Probe>()
      },
    )
    // A browse resource's tabs as the probe found them, kept consistent with registrations made while it ran (each
    // queues another probe, which settles what they changed).
    const before = new Map(probed.map((entry) => [entry.id, entry]))
    const tabsAfter = (id: string, found: Probe) => {
      const entry = entries.get(id)
      const started = before.get(id)
      if (!entry || !started || !found.tabs) return undefined
      const elsewhere = new Set(
        [...entries.values()]
          .filter((other) => other.id !== id && browseOf(other) !== undefined)
          .flatMap((other) => heldTabs(other).map((item) => item.tab)),
      )
      return settled(heldTabs(started), heldTabs(entry), found.tabs, elsewhere)
    }
    // A browse call moved its resource to another tab while the probe ran: the next probe checks that one.
    const retargeted = (entry: Entry) =>
      browseOf(entry) !== undefined && chromeOf(before.get(entry.id) ?? entry)?.targetID !== chromeOf(entry)?.targetID
    // A browse resource lasts as long as it holds tabs: once the relay lists none of them (`gone`), it goes at once,
    // unless a registration gave it one meanwhile.
    result.forEach((found, id) => {
      const entry = entries.get(id)
      if (entry && found.status === "gone" && !tabsAfter(id, found)?.length) drop(entry)
    })
    const updated = [...result].flatMap(([id, found]) => {
      const entry = entries.get(id)
      if (!entry || found.status === "gone") return []
      const meta = found.meta && !retargeted(entry) ? mergeMeta(entry.meta, found.meta) : entry.meta
      const tabs = tabsAfter(id, found) ?? entry.tabs
      if (
        found.status === entry.status &&
        JSON.stringify(meta) === JSON.stringify(entry.meta) &&
        JSON.stringify(tabs) === JSON.stringify(entry.tabs)
      )
        return []
      const next: Entry = { ...entry, status: found.status, meta, ...(tabs ? { tabs } : {}), updatedAt: at }
      entries.set(id, next)
      // The session moved to another tab, or gained or lost one: a live viewer follows it.
      if (
        found.status === "running" &&
        (chromeOf(entry)?.targetID !== chromeOf(next)?.targetID || JSON.stringify(tabs) !== JSON.stringify(entry.tabs))
      )
        void options.browse.update?.(next).catch(() => undefined)
      if (found.status !== "running") {
        lives.get(id)?.controller.abort()
        snapshots.delete(id)
      }
      return [id]
    })
    // The relay has been away for a week: nobody misses these.
    const pruned = [...entries.values()]
      .filter((entry) => entry.status === "stopped" && at - entry.updatedAt > stoppedRetentionMs)
      .map((entry) => {
        entries.delete(entry.id)
        return entry.id
      })
    if (updated.length + pruned.length === 0) return
    persist()
    changed(...updated, ...pruned)
  }

  const capture = async (id: string, maxWidth?: number) => {
    const entry = found(id)
    if (entry.status !== "running" || entry.rig?.live.stream === false)
      throw new BrokerError("gone", "The resource is not running")
    const cached = snapshots.get(id)
    if (cached && cached.maxWidth === maxWidth && now() - cached.at < snapshotMs)
      return { at: cached.at, image: await cached.image }
    const at = now()
    const image = adapterOf(entry)
      .snapshot(entry, maxWidth)
      .then(async (full): Promise<Image> => {
        const wide = maxWidth !== undefined && (full.width ?? size(full.data)?.width ?? Infinity) > maxWidth
        if (maxWidth === undefined || (!wide && full.mime === "image/jpeg")) return full
        const data = await jpeg(full.data, wide ? maxWidth : undefined)
        return { mime: "image/jpeg", data, ...size(data) }
      })
    const taken = { at, image, ...(maxWidth === undefined ? {} : { maxWidth }) }
    snapshots.set(id, taken)
    return image.then(
      (value) => ({ at, image: value }),
      (error: unknown) => {
        if (snapshots.get(id) === taken) snapshots.delete(id)
        throw error
      },
    )
  }

  const snapshot = async (id: string, maxWidth?: number): Promise<Resources.Snapshot> => {
    const { at, image } = await capture(id, maxWidth)
    return {
      mime: image.mime,
      data: Buffer.from(image.data).toString("base64"),
      takenAt: at,
      ...(image.width && image.height ? { width: image.width, height: image.height } : {}),
    }
  }

  const controlMessage = (id: string, viewer: Viewer): ResourceProtocol.ServerMessage => {
    const lock = locks.get(id)
    return {
      type: "control",
      holder: lock ? "user" : null,
      ...(lock ? { expiresAt: lock.expiresAt } : {}),
      mine: lock !== undefined && viewer.lock === lock.token,
    }
  }

  /** The stream follows its most demanding viewer; while nobody watches it stays as it was. */
  const reprofile = (live: Live) => {
    if (live.viewers.size === 0) return
    const profile = [...live.viewers].every((viewer) => viewer.profile === "economy") ? "economy" : "standard"
    if (profile === live.profile) return
    live.profile = profile
    live.profiled?.(profile)
  }

  /** Video only while every viewer can show it; while nobody watches it stays as it was. */
  const reformat = (live: Live) => {
    if (live.viewers.size === 0) return
    const format = [...live.viewers].every((viewer) => viewer.video) ? "h264" : "jpeg"
    if (format === live.format) return
    live.format = format
    live.formatted?.(format)
  }

  const subscribe = (id: string, viewer: Viewer) => {
    const entry = entries.get(id)
    if (!entry) return viewer.close()
    if (entry.status !== "running" || entry.rig?.live.stream === false) {
      viewer.text({ type: "end", reason: "stopped" })
      return viewer.close()
    }
    const adapter = adapterOf(entry)
    const existing = lives.get(id)
    const live: Live = existing ?? {
      controller: new AbortController(),
      viewers: new Set(),
      captures: [],
      frames: 0,
      applied: 0,
      waiters: new Set(),
      profile: viewer.profile,
      format: viewer.video ? "h264" : "jpeg",
      paced: adapter.paced ?? false,
    }
    clearTimeout(live.linger)
    live.linger = undefined
    live.viewers.add(viewer)
    viewer.live = live
    viewer.text(controlMessage(id, viewer))
    const login = logins.get(id)
    if (login && login.token === viewer.lock && login.token === locks.get(id)?.token) viewer.text(login.message)
    const filming = live.hello?.format === "h264"
    if (live.hello && (viewer.video || !filming)) viewer.text(live.hello)
    if (live.meta) viewer.text({ type: "meta", value: live.meta })
    // The frames since the last keyframe are gone, so what comes next means nothing on top of it.
    if (live.keyframe && !filming) offer(viewer, live.keyframe, false)
    if (existing) {
      reprofile(live)
      reformat(live)
      if (filming && live.format === "h264") live.keyframed?.(false)
      return wake(live)
    }
    lives.set(id, live)
    const deliver = (received: Omit<Frame, "index">) => {
      const frame = { ...received, index: ++live.frames }
      if (frame.capturedAt !== undefined) live.captures.push(now() - frame.capturedAt)
      if (frame.keyframe) live.keyframe = frame
      live.viewers.forEach((item) => offer(item, frame, live.hello?.format === "h264"))
    }
    const sink: StreamSink = {
      hello: (hello) => {
        live.hello = { type: "hello", ...hello }
        live.keyframe = undefined
        live.viewers.forEach((item) => {
          item.pending = undefined
          item.waitingKeyframe = true
          if (item.video || hello.format !== "h264") item.text({ type: "hello", ...hello })
        })
      },
      frame: (payload, options = {}) => {
        const keyframe = live.hello?.format !== "h264" || options.keyframe === true
        const encoded = ResourceProtocol.encodeFrame(payload, options.capturedAt ?? now(), keyframe)
        deliver({ encoded, payload, keyframe, capturedAt: options.capturedAt })
      },
      encoded: (encoded) => {
        const frame = ResourceProtocol.decodeFrame(encoded)
        if (!frame) return
        const keyframe = live.hello?.format !== "h264" || frame.keyframe
        deliver({ encoded, payload: frame.payload, keyframe, capturedAt: frame.capturedAt })
      },
      meta: (value) => {
        live.meta = value
        live.viewers.forEach((item) => item.text({ type: "meta", value }))
      },
      notice: (message) => live.viewers.forEach((item) => item.text({ type: "notice", message })),
      profile: () => live.profile,
      onProfile: (listener) => {
        live.profiled = listener
      },
      format: () => live.format,
      onFormat: (listener) => {
        live.formatted = listener
      },
      onKeyframe: (listener) => {
        live.keyframed = listener
      },
      ready: () => anyReady(live),
      whenReady: (signal) =>
        new Promise<void>((resolve) => {
          if (anyReady(live) || signal?.aborted) return resolve()
          const done = () => {
            live.waiters.delete(done)
            signal?.removeEventListener("abort", done)
            resolve()
          }
          live.waiters.add(done)
          signal?.addEventListener("abort", done, { once: true })
        }),
    }
    live.ticker = setInterval(() => report(live), statsMs)
    void adapter
      .stream(entry, sink, live.controller.signal)
      .then(
        () => ({ type: "end" as const, reason: "ended" }),
        (error: unknown) => ({
          type: "error" as const,
          message: String(error instanceof Error ? error.message : error),
        }),
      )
      .then((message) => {
        clearInterval(live.ticker)
        clearTimeout(live.linger)
        live.waiters.forEach((wake) => wake())
        if (lives.get(id) !== live) return
        lives.delete(id)
        if (live.controller.signal.aborted && live.viewers.size === 0) return
        live.viewers.forEach((item) => {
          item.text(message)
          item.close()
        })
      })
  }

  /** Per-viewer delivery counters plus the capture → server age of the last interval, every `statsMs`. */
  const report = (live: Live) => {
    const ages = live.captures.splice(0).toSorted((a, b) => a - b)
    const capture =
      ages.length > 0
        ? {
            p50: Math.round(ages[Math.floor(ages.length / 2)] ?? 0),
            p95: Math.round(ages[Math.floor(ages.length * 0.95)] ?? 0),
          }
        : undefined
    live.viewers.forEach((viewer) =>
      viewer.text({
        type: "stats",
        hub: now(),
        ...(capture ? { capture } : {}),
        ...viewer.stats,
        ...(viewer.acked === undefined ? {} : { inFlight: viewer.sent - viewer.acked }),
        applied: live.applied,
      }),
    )
  }

  /** Whether `viewer` can take another frame now: within its byte budget and, if it acknowledges, its frames in flight. */
  const ready = (viewer: Viewer, video: boolean) =>
    viewer.buffered() <= (video ? maxBufferedVideo : maxBufferedImages) &&
    (viewer.acked === undefined ||
      viewer.sent - viewer.acked <
        (video ? ResourceProtocol.maxVideoFramesInFlight : ResourceProtocol.maxFramesInFlight))

  /** Some viewer could take a new frame right now (adapters that capture on demand pace themselves by this). */
  const anyReady = (live: Live) =>
    (live.viewers.size === 0 && !live.paced) ||
    [...live.viewers].some((viewer) => !viewer.pending && ready(viewer, live.hello?.format === "h264"))

  const wake = (live: Live | undefined) => {
    if (!live || live.waiters.size === 0 || !anyReady(live)) return
    live.waiters.forEach((done) => done())
  }

  const send = (viewer: Viewer, frame: Frame) => {
    viewer.waitingKeyframe = false
    viewer.sent++
    viewer.stats.frames++
    viewer.stats.bytes += frame.encoded.byteLength
    if (viewer.echo && shows(frame, viewer.echo)) {
      viewer.text({ type: "echo", seq: viewer.echo.seq })
      viewer.echo = undefined
    }
    viewer.frame(frame)
  }

  /**
   * Delivers one frame to one viewer, so a slow viewer never holds back a fast one. Images that do not fit replace
   * the viewer's held-back frame, sent by `flush` when it catches up. H.264 deltas that do not fit are dropped and, once
   * it has caught up, `flush` asks for a keyframe.
   */
  const offer = (viewer: Viewer, frame: Frame, video: boolean) => {
    if (video && !viewer.video) return
    if (viewer.waitingKeyframe && !frame.keyframe) return void viewer.stats.dropped++
    if (ready(viewer, video)) {
      if (viewer.pending) viewer.stats.replaced++
      viewer.pending = undefined
      return send(viewer, frame)
    }
    if (video) {
      viewer.waitingKeyframe = true
      viewer.behind = true
      viewer.stats.dropped++
      return schedule(viewer)
    }
    if (viewer.pending) viewer.stats.replaced++
    viewer.pending = frame
    schedule(viewer)
  }

  /** Sends the held-back frame once the viewer has room; called on drain, acknowledgement and a short retry. */
  const flush = (viewer: Viewer) => {
    if (viewer.behind) {
      // Room for pictures means nearly everything on the way has arrived.
      if (!ready(viewer, false)) return schedule(viewer)
      viewer.behind = false
      viewer.live?.keyframed?.(true)
    }
    const frame = viewer.pending
    if (frame && !ready(viewer, false)) return schedule(viewer)
    if (frame) {
      viewer.pending = undefined
      send(viewer, frame)
    }
    wake(viewer.live)
  }

  // Bun reports drain only past its own backpressure limit, far above the image budget, so also poll briefly.
  const schedule = (viewer: Viewer) => {
    if (viewer.retry) return
    viewer.retry = setTimeout(() => {
      viewer.retry = undefined
      flush(viewer)
    }, retryMs)
  }

  /**
   * The stream outlives its last viewer by `lingerMs` (or the adapter's), so a viewer that reconnects (app back from
   * the background, a network change) gets the cached frame at once and the adapter does not restart its capture.
   */
  const unsubscribe = (id: string, viewer: Viewer) => {
    clearTimeout(viewer.retry)
    viewer.pending = undefined
    viewer.live = undefined
    const live = lives.get(id)
    if (!live) return
    live.viewers.delete(viewer)
    if (live.viewers.size > 0) {
      reprofile(live)
      reformat(live)
      return wake(live)
    }
    const entry = entries.get(id)
    live.linger = setTimeout(
      () => {
        if (live.viewers.size > 0 || lives.get(id) !== live) return
        lives.delete(id)
        clearInterval(live.ticker)
        live.controller.abort()
      },
      (entry && adapterOf(entry).lingerMs) ?? lingerMs,
    )
    live.linger.unref()
  }

  const applyInput = (
    id: string,
    token: string | undefined,
    events: readonly ResourceProtocol.Input[],
    numbered?: { readonly viewer: Viewer; readonly seq: number },
  ) => {
    const entry = entries.get(id)
    const lock = locks.get(id)
    if (!entry) return "not_found" as const
    if (!lock || !token || lock.token !== token) return "not_in_control" as const
    if (entry.rig?.live.input === false) return "unsupported" as const
    // A batch with an input the resource's capabilities refuse is not applied at all.
    if (events.some((event) => !allowed(entry.capabilities, event))) return "not_allowed" as const
    if (!unlisted(entry)) locks.set(id, { ...lock, expiresAt: now() + Resources.limits.controlIdleMs })
    if (unlisted(entry) && now() - (renewals.get(id) ?? 0) > directSettings.renewMs)
      // Without an answer it ends by itself, before the hub's.
      void renewDirect(id)
        .then((held) => held && locks.has(id) && locks.set(id, held))
        .catch(() => undefined)
    const queue = queues.get(id) ?? inputQueue(id)
    const done = numbered
      ? (at: number | undefined) => {
          numbered.viewer.echo = { seq: numbered.seq, at, after: numbered.viewer.live?.frames ?? 0 }
        }
      : undefined
    return queue.enqueue(token, events, done) ? ("ok" as const) : ("input_overflow" as const)
  }

  const toController = (id: string, message: ResourceProtocol.ServerMessage) => {
    const lock = locks.get(id)
    lives.get(id)?.viewers.forEach((viewer) => lock && viewer.lock === lock.token && viewer.text(message))
  }

  /** Types a login, and tells only the viewer in control how it went. */
  const typeLogin = async (entry: Entry, event: Extract<ResourceProtocol.Input, { type: "login" }>) => {
    const result = await adapterOf(entry).login?.(entry, event)
    const message = { type: "login", id: event.id, result: result ?? "failed" } as const
    const lock = locks.get(entry.id)
    if (lock) logins.set(entry.id, { token: lock.token, message })
    toController(entry.id, message)
  }

  const inputQueue = (id: string) => {
    const known = entries.get(id)
    const queue = makeInputQueue({
      window: known && adapterOf(known).inputWindow,
      apply: async (event) => {
        const entry = entries.get(id)
        if (!entry) return
        const applied =
          event.type === "login" ? await typeLogin(entry, event) : await adapterOf(entry).input(entry, event)
        // A browser's frames carry this server's clock; a device's its own, which the rig tells.
        const at = applied ?? (entry.rig ? undefined : now())
        const live = lives.get(id)
        if (live) live.applied++
        return at
      },
      holds: (token) => locks.get(id)?.token === token,
      failed: (error) => {
        // Text may be a password: report the failure without the event.
        console.error(`resources: ${id} input failed`, error instanceof Error ? error.message : "unknown")
        toController(id, { type: "error", message: "input_failed" })
      },
    })
    queues.set(id, queue)
    return queue
  }

  const image = async (id: string, url: URL) => {
    const width = Number(url.searchParams.get("maxWidth") ?? 0)
    const maxWidth =
      Number.isInteger(width) && width >= 64 ? Math.min(width, Resources.limits.snapshotMaxWidth) : undefined
    const result = await capture(id, maxWidth).then(
      (value) => ({ value }),
      (error: unknown) => ({ error: brokerError(error) }),
    )
    if ("error" in result) {
      if (result.error.reason === "gone") return Response.json({ reason: "gone" }, { status: 409 })
      return new Response(result.error.message, { status: result.error.reason === "not_found" ? 404 : 502 })
    }
    const value = result.value.image
    return new Response(value.data, {
      headers: {
        "content-type": value.mime,
        "cache-control": "no-store",
        "x-taken-at": String(result.value.at),
        ...(value.width ? { "x-width": String(value.width), "x-height": String(value.height ?? 0) } : {}),
      },
    })
  }

  const fetch = async (request: Request, server: Server<SocketData>) => {
    const url = new URL(request.url)
    const parts = url.pathname.split("/").filter(Boolean)
    if (url.pathname === "/companion") {
      if (!options.companion?.accepts(request)) return status(404)
      return server.upgrade(request, { data: { companion: true } }) ? undefined : status(400)
    }
    if (parts[0] !== "resources" || parts.length !== 3) return status(404)
    const id = decodeURIComponent(parts[1] ?? "")
    const action = parts[2]
    const claims = verify(secret, url.searchParams.get("ticket") ?? "", id, now())
    if (!claims) return status(401)
    if (!entries.has(id)) return status(404)
    if (action === "snapshot" && request.method === "GET") return image(id, url)
    if (action === "stream" && request.method === "GET") {
      const data: ViewerData = {
        id,
        capability: claims.c,
        ...(claims.l ? { lock: claims.l } : {}),
        video: url.searchParams.get("formats")?.split(",").includes("h264") ?? false,
      }
      if (server.upgrade(request, { data })) return undefined
      return mjpeg(id, data)
    }
    if (action === "input" && request.method === "POST") {
      if (claims.c !== "control") return status(403)
      const input = decodeInputs(await request.json().catch(() => undefined))
      if (Option.isNone(input)) return status(400)
      const result = applyInput(id, claims.l, input.value.events)
      return result === "ok" ? Response.json({}) : Response.json({ error: result }, { status: 409 })
    }
    return status(404)
  }

  const mjpeg = (id: string, data: ViewerData) => {
    const boundary = "opencode-frame"
    const encoder = new TextEncoder()
    let viewer: Viewer | undefined
    let repeat: ReturnType<typeof setTimeout> | undefined
    // Counted in bytes (not chunks): `desiredSize` is the room left below the image budget, negative past it.
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          viewer = {
            capability: data.capability,
            video: false,
            waitingKeyframe: false,
            sent: 0,
            profile: "standard",
            stats: { frames: 0, bytes: 0, replaced: 0, dropped: 0 },
            text: () => {},
            frame: (frame) => {
              if (lives.get(id)?.hello?.format !== "jpeg") return
              const head = encoder.encode(
                `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.payload.byteLength}\r\n\r\n`,
              )
              const part = new Uint8Array(head.byteLength + frame.payload.byteLength + 2)
              part.set(head)
              part.set(frame.payload, head.byteLength)
              part.set([13, 10], head.byteLength + frame.payload.byteLength)
              controller.enqueue(part)
              // HTTP clients show a part only when the next boundary arrives; screens that only send changes would
              // leave the newest one hidden, so repeat it once if nothing newer follows.
              clearTimeout(repeat)
              repeat = setTimeout(() => {
                if ((controller.desiredSize ?? 0) > 0) controller.enqueue(part)
              }, mjpegRepeatMs)
            },
            buffered: () => Math.max(0, maxBufferedImages - (controller.desiredSize ?? 0)),
            close: () => {
              clearTimeout(repeat)
              controller.close()
            },
          }
          subscribe(id, viewer)
        },
        pull() {
          if (viewer) flush(viewer)
        },
        cancel() {
          clearTimeout(repeat)
          if (viewer) unsubscribe(id, viewer)
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: maxBufferedImages }),
    )
    return new Response(body, {
      headers: {
        "content-type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    })
  }

  const sockets = new WeakMap<ServerWebSocket<SocketData>, Viewer>()
  const websocket = {
    open(socket: ServerWebSocket<SocketData>) {
      if (isCompanion(socket)) return options.companion?.open(socket)
      if (!isViewer(socket)) return
      const viewer: Viewer = {
        capability: socket.data.capability,
        ...(socket.data.lock ? { lock: socket.data.lock } : {}),
        video: socket.data.video,
        waitingKeyframe: true,
        sent: 0,
        profile: "standard",
        stats: { frames: 0, bytes: 0, replaced: 0, dropped: 0 },
        text: (message) => void socket.send(JSON.stringify(message)),
        frame: (frame) => void socket.send(frame.encoded),
        buffered: () => socket.getBufferedAmount(),
        close: () => socket.close(1000),
      }
      sockets.set(socket, viewer)
      viewer.text({
        type: "features",
        ack: true,
        auth: true,
        profiles: ResourceProtocol.Profile.literals,
        echo: true,
      })
      subscribe(socket.data.id, viewer)
    },
    message(socket: ServerWebSocket<SocketData>, message: string | Buffer) {
      if (typeof message !== "string") return
      if (!isViewer(socket)) return options.companion?.message(message)
      const parsed = decodeClient(message)
      if (Option.isNone(parsed)) return void socket.send(JSON.stringify({ type: "error", message: "invalid message" }))
      if (parsed.value.type === "ping")
        return void socket.send(JSON.stringify({ type: "pong", t: parsed.value.t, hub: now() }))
      const viewer = sockets.get(socket)
      if (!viewer) return
      if (parsed.value.type === "ack") {
        viewer.acked = Math.min(viewer.sent, Math.max(viewer.acked ?? 0, parsed.value.n))
        return flush(viewer)
      }
      if (parsed.value.type === "profile") {
        viewer.profile = parsed.value.value
        return viewer.live && reprofile(viewer.live)
      }
      if (parsed.value.type === "keyframe") {
        viewer.waitingKeyframe = true
        return viewer.live?.keyframed?.(false)
      }
      if (parsed.value.type === "auth") {
        // Taking control upgrades this socket instead of opening another, so the stream keeps running.
        const claims = verify(secret, parsed.value.ticket, socket.data.id, now())
        if (!claims) return void socket.send(JSON.stringify({ type: "error", message: "invalid_ticket" }))
        viewer.capability = claims.c
        viewer.lock = claims.l
        return viewer.text(controlMessage(socket.data.id, viewer))
      }
      if (viewer.capability !== "control")
        return void socket.send(JSON.stringify({ type: "error", message: "not_in_control" }))
      const seq = parsed.value.seq
      const result = applyInput(
        socket.data.id,
        viewer.lock,
        parsed.value.events,
        seq === undefined ? undefined : { viewer, seq },
      )
      if (result !== "ok") socket.send(JSON.stringify({ type: "error", message: result }))
    },
    drain(socket: ServerWebSocket<SocketData>) {
      const viewer = sockets.get(socket)
      if (viewer) flush(viewer)
    },
    close(socket: ServerWebSocket<SocketData>) {
      if (isCompanion(socket)) return options.companion?.close(socket)
      if (!isViewer(socket)) return
      const viewer = sockets.get(socket)
      if (viewer) unsubscribe(socket.data.id, viewer)
    },
  }

  const serve = (port: number) => {
    const listening = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 120, fetch, websocket })
    listening.unref()
    return listening
  }
  let server: ReturnType<typeof serve> | undefined
  const timers: ReturnType<typeof setInterval>[] = []
  const every = (ms: number, run: () => unknown) => {
    const timer = setInterval(run, ms)
    timer.unref()
    timers.push(timer)
  }

  /**
   * Serves viewers on loopback `port` (0: any). Another process may hold it (a server that is still stopping, or a
   * second one on this machine): then any free port serves the clients of this machine, which go by `loopbackPort`, and
   * with `insist` the one the proxy forwards to is taken as soon as it is free.
   */
  const bind = (port: number, insist = false) => {
    try {
      server = serve(port)
    } catch (error) {
      server = serve(0)
      console.error(`resources: 127.0.0.1:${port} is taken; serving on ${server.port}`, message(error))
      if (!insist) return
      const retry = setInterval(() => {
        const other = server
        try {
          server = serve(port)
        } catch {
          return
        }
        clearInterval(retry)
        // Its open viewers stay until they leave.
        void other?.stop()
      }, options.portRetryMs ?? portRetryMs)
      retry.unref()
      timers.push(retry)
    }
  }

  let unwatch: (() => void) | undefined
  const start = async (listening?: { readonly port: number; readonly insist?: boolean }) => {
    if (listening) bind(listening.port, listening.insist)
    every(1_000, () => void expire())
    every(options.probeMs ?? 5_000, () => probing === 0 && void probe())
    unwatch = devicesOf?.source.watch(devices)
    if (options.direct) every(directSettings.checkMs, checkDirect)
    await load()
    await probe()
  }

  const close = () => {
    timers.forEach(clearInterval)
    unwatch?.()
    lives.forEach((live) => {
      clearTimeout(live.linger)
      clearInterval(live.ticker)
      live.controller.abort()
    })
    void server?.stop(true)
  }

  return {
    start,
    close,
    listen,
    /** Every resource, newest use first. */
    list: () =>
      [...entries.values()]
        .filter((entry) => !unlisted(entry))
        .map(view)
        .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt),
    get: (id: string) => view(listed(id)),
    upsert,
    remove,
    finish,
    /** Queues a `changed` event for `ids`, relayed like every other. */
    announce: (ids: readonly string[]) => emit({ type: "changed", ids }),
    control,
    direct,
    ticket: (id: string, capability: Resources.Capability) => ticket(listed(id).id, capability),
    snapshot: (id: string, maxWidth?: number) => snapshot(listed(id).id, maxWidth),
    /** What Alexandre controls now, or gave back and is still being cleared of what he typed in secret. */
    locks: () =>
      [...new Map([...clearing, ...locks])].flatMap(([id, lock]): Lock[] => {
        const entry = entries.get(id)
        if (!entry || unlisted(entry)) return []
        return [
          {
            id,
            kind: entry.kind,
            label: label(entry),
            meta: entry.meta,
            ...(entry.owner ? { owner: entry.owner } : {}),
            expiresAt: lock.expiresAt,
            ...(browseOf(entry) === undefined ? {} : { tabs: heldTabs(entry) }),
          },
        ]
      }),
    /** Every viewer of each live stream, for measurements and tests. */
    streams: () =>
      [...lives].map(([id, live]) => ({
        id,
        viewers: [...live.viewers].map((viewer) => ({
          capability: viewer.capability,
          profile: viewer.profile,
          acknowledging: viewer.acked !== undefined,
          ...viewer.stats,
        })),
      })),
    /** The tabs a browse resource holds, as the broker last knew them. */
    tabs: (id: string) => heldTabs(found(id)),
    port: () => server?.port ?? 0,
    probe,
    expire,
  }
}

export type ResourceBroker = ReturnType<typeof createBroker>

declare global {
  var opencodeCustomResourceBroker: ResourceBroker | undefined
}

/** One per server process. Not module scope: the plugin loader evaluates this module again for every Location. */
export function sharedBroker(env: Readonly<Record<string, string | undefined>> = process.env) {
  if (globalThis.opencodeCustomResourceBroker) return globalThis.opencodeCustomResourceBroker
  const adapter = makeRigAdapter({ command: () => rigCommand(env) })
  const hub = rigEnabled(env) ? undefined : remoteControl()
  const companion = makeCompanion()
  const broker = createBroker({
    browse: makeBrowseAdapter(companion),
    companion,
    ...(rigEnabled(env) ? { rig: { source: rigSource(env), adapter } } : {}),
    ...(hub ? { direct: { source: rigSource(env, true), adapter, control: hub } } : {}),
    file: path.join(
      env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"),
      "opencode/resources-hub/resources.json",
    ),
  })
  globalThis.opencodeCustomResourceBroker = broker
  process.once("exit", () => adapter.close())
  const configured = env.OPENCODE_RESOURCES_HUB_PORT
  void broker
    .start({ port: Number(configured ?? 4179), insist: configured !== undefined })
    .catch((error: unknown) => console.error("resources: the broker did not start", message(error)))
  return broker
}

export const idFor = (browse: string) => `chrome:browse:${browse}`

/**
 * The entry's history after `input`: the call's command added at its start (a call seen only once it ended starts and
 * ends then), or ended when it comes back with `running: false`. The oldest fall off past `limits.activityKept`.
 */
function record(
  current: readonly StoredActivity[],
  input: Upsert["activity"],
  owner: Resources.Owner | undefined,
  at: number,
): StoredActivity[] {
  if (!input) return [...current]
  if (current.some((item) => item.call === input.call))
    return current.map((item) =>
      item.call === input.call && !input.running ? { ...item, endedAt: item.endedAt ?? at } : item,
    )
  const next: StoredActivity = {
    call: input.call,
    command: shown(input.command),
    at,
    ...(owner ? { sessionID: owner.sessionID } : {}),
    ...(owner?.agent ? { agent: owner.agent } : {}),
    ...(input.running ? {} : { endedAt: at }),
  }
  return recent([...current, next], at).slice(-Resources.limits.activityKept)
}

/** rev. 2026-11-18: the history without commands older than `limits.activityMaxAgeMs`. */
function recent(activity: readonly StoredActivity[], at: number) {
  return activity.filter((item) => at - item.at < Resources.limits.activityMaxAgeMs)
}

/** The command as the history shows it: leading `NAME=value` assignments (often tokens) dropped, one short line. */
function shown(command: string) {
  const line = command
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "")
  const limit = Resources.limits.activityCommandLength
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line
}

/** The browse owner a resource shows the tabs of (`chrome:browse:<owner>`), if any. */
function browseOf(entry: Pick<Entry, "meta">) {
  return entry.meta.kind === "chrome" ? entry.meta.browse : undefined
}

function chromeOf(entry: Pick<Entry, "meta">) {
  return entry.meta.kind === "chrome" ? entry.meta : undefined
}

/**
 * A browse resource's tabs after a probe that started when it held `before`: the ones the probe found, except those a
 * registration moved to another resource meanwhile or another resource holds now, and the ones registrations added.
 */
function settled(
  before: readonly BrowseTab[],
  current: readonly BrowseTab[],
  probed: readonly BrowseTab[],
  elsewhere: ReadonlySet<number>,
) {
  const has = (tabs: readonly BrowseTab[], tab: number) => tabs.some((item) => item.tab === tab)
  return [
    ...probed.filter((item) => has(current, item.tab) || (!has(before, item.tab) && !elsewhere.has(item.tab))),
    ...current.filter((item) => !has(before, item.tab) && !has(probed, item.tab)),
  ]
}

function untargeted(meta: Resources.ChromeMeta): Resources.ChromeMeta {
  const { targetID: _, ...rest } = meta
  return rest
}

function mergeMeta(current: Resources.Meta, next: Resources.Meta): Resources.Meta {
  if (current.kind !== next.kind) return next
  const defined = Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined))
  return { ...current, ...defined } as Resources.Meta
}

function label(entry: Pick<Entry, "name" | "meta">) {
  if (entry.name) return entry.name
  const meta = chromeOf(entry)
  return `Navegador · ${(meta?.url && URL.parse(meta.url)?.host) || meta?.browse}`
}

/** Whether `capabilities` let `event` through: `false` refuses navigation (and the back button) or tab switching. */
function allowed(capabilities: Resources.Capabilities | undefined, event: ResourceProtocol.Input) {
  if (event.type === "navigate")
    return event.action === "tab" ? capabilities?.tabs !== false : capabilities?.navigation !== false
  if (event.type === "button" && event.button === "back") return capabilities?.navigation !== false
  return true
}

/** Whether `frame` was captured after the input of `echo` was applied; without both times, whether it came after. */
function shows(frame: Frame, echo: NonNullable<Viewer["echo"]>) {
  if (echo.at === undefined || frame.capturedAt === undefined) return frame.index > echo.after
  return frame.capturedAt >= echo.at
}

function status(code: number) {
  return new Response(null, { status: code })
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

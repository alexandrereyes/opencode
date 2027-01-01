export * as Resources from "./rpc.js"

import { Rpc } from "@opencode/plugin/rpc"
import { optional } from "@opencode/schema/schema"
import { Schema } from "effect"

/**
 * Contract shared by the plugin, the resources broker, the adapters and the native apps' mirror
 * (`OpenCodeKit/SessionResources.swift`). Change it only compatibly: add optional fields, never rename or
 * narrow existing ones. The full specification lives in `docs/resources.md`.
 */
export const Kind = Schema.Literals(["ios-simulator", "android-emulator", "chrome"]).annotate({
  identifier: "Resources.Kind",
})
export type Kind = typeof Kind.Type

/** `rig:<allocation id>` for a device of the rig, `chrome:browse:<owner>` for a session's browser tabs. Opaque to clients. */
export const ID = Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(300)).annotate({
  identifier: "Resources.ID",
})

/**
 * What the lists show, in priority order: `user` (Alexandre holds control), `agent` (an agent used it in the last
 * 90 seconds), `live` (running, used in the last 10 minutes), `idle` (running, unused for longer: "Livre"),
 * `stopped` (exists but is not running) and `gone` (no longer exists).
 */
export const State = Schema.Literals(["user", "agent", "live", "idle", "stopped", "gone"]).annotate({
  identifier: "Resources.State",
})
export type State = typeof State.Type

export interface Owner extends Schema.Schema.Type<typeof Owner> {}
export const Owner = Schema.Struct({
  /** Session whose tool call used the resource; a subagent's own session when a subagent used it. */
  sessionID: Schema.String,
  /** Top-level session of that family; lists group by it. Equals `sessionID` for root sessions. */
  rootSessionID: Schema.String,
  /** Agent of `sessionID`, for "via <subagente>". */
  agent: optional(Schema.String),
  /** rev. 2026-11-18: the session's and its root's titles, when the server that lists it knows them. */
  title: optional(Schema.String),
  rootTitle: optional(Schema.String),
  /**
   * rev. 2026-11-18: how the owner is known. `command` (or absent, as on older servers): an agent command named the
   * resource. `process`: a process using it now (`Test`) carries the session in its environment
   * (`OPENCODE_SESSION_ID`). `folder`: that process runs in a folder named after a session's worktree. `rig`: the rig
   * gave the device to that session. `process` and `folder` come from older servers only.
   */
  source: optional(Schema.Literals(["command", "process", "folder", "rig"])),
  /** rev. 2026-11-18: a guess (`source: folder`): the app says "provável". */
  probable: optional(Schema.Boolean),
  /**
   * The server (`custom.instance`) `sessionID` belongs to, when the rig knows it. Another server's session has no
   * family here: `rootSessionID` is then `sessionID` itself, and the app matches it with the family it has.
   */
  instanceID: optional(Schema.String),
}).annotate({ identifier: "Resources.Owner" })

/**
 * rev. 2026-11-18, older servers only: a process using the resource outside any agent command the plugin saw (a test
 * run's `xcodebuild`, Appium, `adb -s … instrument`, `dotnet test`): "Em uso por teste".
 */
export interface Test extends Schema.Schema.Type<typeof Test> {}
export const Test = Schema.Struct({
  /** The runner's command line (the outermost test runner above the process that names the resource), shortened. */
  command: Schema.String,
  /** Epoch ms when that runner started. */
  since: Schema.Number,
  /** `OPENCODE_SESSION_ID` from the process environment, when the command that started it exported it. */
  sessionID: optional(Schema.String),
  /** A worktree-like folder in the process chain's command lines (`…/Worktrees/<name>`, `run-<name>`, `repo-<name>`). */
  folder: optional(Schema.String),
}).annotate({ identifier: "Resources.Test" })

/**
 * rev. 2026-11-11: who started an emulator (`emulator -avd`, `android-emulator --detach -avd`), with the session's and
 * its root's titles as they were then, for "ligado por Frente D (Onboarding)". It goes when the emulator stops.
 */
export interface StartedBy extends Schema.Schema.Type<typeof StartedBy> {}
export const StartedBy = Schema.Struct({
  sessionID: Schema.String,
  rootSessionID: Schema.String,
  agent: optional(Schema.String),
  title: optional(Schema.String),
  rootTitle: optional(Schema.String),
  at: Schema.Number,
}).annotate({ identifier: "Resources.StartedBy" })

export interface IOSSimulatorMeta extends Schema.Schema.Type<typeof IOSSimulatorMeta> {}
export const IOSSimulatorMeta = Schema.Struct({
  kind: Schema.Literal("ios-simulator"),
  udid: Schema.String,
  /** Simulator name, for example `OpenCode Salto Turno`. */
  name: optional(Schema.String),
  /** Device type, for example `iPhone 17`. */
  device: optional(Schema.String),
  runtime: optional(Schema.String),
  /** The rig's machine that runs it. */
  machine: optional(Schema.String),
}).annotate({ identifier: "Resources.IOSSimulatorMeta" })

export interface AndroidEmulatorMeta extends Schema.Schema.Type<typeof AndroidEmulatorMeta> {}
export const AndroidEmulatorMeta = Schema.Struct({
  kind: Schema.Literal("android-emulator"),
  /** adb serial, for example `emulator-5554`. Missing until the emulator is attached to adb. */
  serial: optional(Schema.String),
  avd: optional(Schema.String),
  consolePort: optional(Schema.Int),
  grpcPort: optional(Schema.Int),
  /** Device model, for example `Pixel 9`. */
  device: optional(Schema.String),
  /** The rig's machine that runs it. */
  machine: optional(Schema.String),
}).annotate({ identifier: "Resources.AndroidEmulatorMeta" })

export interface ChromeMeta extends Schema.Schema.Type<typeof ChromeMeta> {}
export const ChromeMeta = Schema.Struct({
  kind: Schema.Literal("chrome"),
  /** `playwright-cli -s=<session>` name (`default` without `-s`). */
  session: optional(Schema.String),
  /** Directory where `playwright-cli` ran: its sessions are per workspace, so `default` differs between worktrees. */
  workspace: optional(Schema.String),
  /** CDP HTTP endpoint, for example `http://127.0.0.1:9333`; for a browse resource, the browse relay's. */
  cdp: optional(Schema.String),
  /**
   * rev. 2026-11-07 (`browse-handoff-remoto.md`): a browse resource, reached through the browse relay at `cdp`. Since
   * rev. 2026-11-16 an OpenCode session's ID among them (`mcp-` and 8 hex digits, browse 0.1.0's owner of its tabs);
   * since rev. 2026-11-22 (browse 0.1.5, which shows every tab to every agent) the tabs shown are the ones that
   * session's calls named or opened, and only its handoff's tab while one waits.
   */
  browse: optional(Schema.String),
  /** CDP target (page) the viewer follows; for a browse resource (rev. 2026-11-16), browse's integer tab ID. */
  targetID: optional(Schema.String),
  url: optional(Schema.String),
  title: optional(Schema.String),
}).annotate({ identifier: "Resources.ChromeMeta" })

export const Meta = Schema.Union([IOSSimulatorMeta, AndroidEmulatorMeta, ChromeMeta]).annotate({
  identifier: "Resources.Meta",
})
export type Meta = typeof Meta.Type

export interface Control extends Schema.Schema.Type<typeof Control> {}
export const Control = Schema.Struct({
  holder: Schema.Literal("user"),
  since: Schema.Number,
  /** Epoch milliseconds; every input renews it by `limits.controlIdleMs`. */
  expiresAt: Schema.Number,
}).annotate({ identifier: "Resources.Control" })

export interface Activity extends Schema.Schema.Type<typeof Activity> {}
export const Activity = Schema.Struct({
  /** Epoch ms when the command started (or, for one first seen in its result, when it ended). */
  at: Schema.Number,
  /** The shell command, without leading `NAME=value` assignments, whitespace collapsed, at most 160 characters. */
  command: Schema.String,
  /** Session whose tool call ran it, and its agent. */
  sessionID: optional(Schema.String),
  agent: optional(Schema.String),
  /** Still running: the resource stays `agent` until the command ends. */
  running: optional(Schema.Boolean),
}).annotate({ identifier: "Resources.Activity" })

/**
 * rev. 2026-11-07 (`browse-handoff-remoto.md`): what the viewer may offer, beyond watching and touching. `false` means
 * the broker refuses it (`error not_allowed`), so the viewer hides it; absent means allowed, as on every resource before.
 */
export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}
export const Capabilities = Schema.Struct({
  /** The address bar, back, forward and reload (`navigate` inputs with `url`, `back`, `forward`, `reload`). */
  navigation: optional(Schema.Boolean),
  /** Switching tabs (`navigate` with `tab`) and the tab list. */
  tabs: optional(Schema.Boolean),
  /**
   * `focus` (bring the tab to the front in its own browser on the Mac). Unlike the others it is offered only when
   * `true`: absent means the resource has no such action.
   */
  focus: optional(Schema.Boolean),
  /**
   * rev. 2026-11-11: `stop` (shut the emulator down, `custom.resources/stop`). Like `focus`, offered only when `true`:
   * older servers offer it on Android emulators; this one never does (the rig owns its devices).
   */
  stop: optional(Schema.Boolean),
  /** Taking control. `false` on a device the rig runs a test on: it can only be watched. */
  control: optional(Schema.Boolean),
}).annotate({ identifier: "Resources.Capabilities" })

/** rev. 2026-11-07: the browse handoff a `chrome:browse:<owner>` resource waits on (`browse-handoff-remoto.md`). */
export interface Handoff extends Schema.Schema.Type<typeof Handoff> {}
export const Handoff = Schema.Struct({
  /** `custom.browser-handoffs` item ID. */
  id: Schema.String,
  /** The agent session whose call waits (top-level or a subagent); `owner` names the same session and its root. */
  sessionID: Schema.String,
  message: Schema.String,
  since: Schema.Number,
  /**
   * The machine the tab's Chrome runs on (`machine.ts`: SHA-256 of its `IOPlatformUUID`), present only when the plugin
   * can vouch for it: the browse relay runs on the server's Mac and accepts browsers on loopback only. The Mac app shows
   * "Abrir no Chrome" only when it equals its own.
   */
  machine: optional(Schema.String),
}).annotate({ identifier: "Resources.Handoff" })

export interface Resource extends Schema.Schema.Type<typeof Resource> {}
export const Resource = Schema.Struct({
  id: ID,
  kind: Kind,
  /** Short display name, for example `iPhone 17 · OpenCode Salto Turno` or `localhost:5173/login`. */
  label: Schema.String,
  /** Optional purpose given by explicit registration. */
  purpose: optional(Schema.String),
  /**
   * The session that used it last, whose family lists it (rev. 2026-11-11: commands that only ask about an emulator,
   * such as `adb devices` or `adb emu avd name`, do not count); `lastUsedAt` says when.
   */
  owner: optional(Owner),
  /** rev. 2026-11-11: see `StartedBy`; absent when no agent command started it (and on older hubs). */
  startedBy: optional(StartedBy),
  /**
   * rev. 2026-11-18: the owner that expired (its session is gone, or it has not used the resource for
   * `limits.ownerIdleMs`): the app says "último uso há … por …". `owner` is then absent.
   */
  previousOwner: optional(Owner),
  /** rev. 2026-11-18: see `Test`. */
  test: optional(Test),
  state: State,
  control: optional(Control),
  meta: Meta,
  discoveredAt: Schema.Number,
  lastUsedAt: Schema.Number,
  updatedAt: Schema.Number,
  /** Whether it can be streamed live and takes input now. */
  live: Schema.Struct({ stream: Schema.Boolean, input: Schema.Boolean }),
  /** The agents' latest shell commands that named it, newest first; absent until one does (and on older hubs). */
  activity: optional(Schema.Array(Activity)),
  /**
   * rev. 2026-11-07: see `Capabilities`. `chrome:browse:<owner>` resources: `browseCapabilities` while no handoff waits,
   * `handoffCapabilities` while one does. Rig devices: `control` only.
   */
  capabilities: optional(Capabilities),
  /** rev. 2026-11-07: present on a `chrome:browse:<owner>` resource while a browse handoff waits on its tab. */
  handoff: optional(Handoff),
  /**
   * rev. 2026-11-09: the machine a `chrome:browse:<owner>` resource's Chrome runs on, as `Handoff.machine` (which
   * keeps it while a handoff waits): the Mac app offers "Abrir no Chrome" only when it equals its own.
   */
  machine: optional(Schema.String),
  /** The rig's machine that runs the device (`mac`, `ms-01`…); absent on browse resources. */
  node: optional(Schema.String),
}).annotate({ identifier: "Resources.Resource" })

/**
 * rev. 2026-11-09 (`browse-handoff-remoto.md`): a browse resource while no handoff waits: Alexandre, once he takes
 * control, may navigate and switch among the session's own tabs (browse keeps each to its allowlist), and on the Mac
 * bring the tab to the front.
 */
export const browseCapabilities = {
  navigation: true,
  tabs: true,
  focus: true,
  control: true,
} as const satisfies Capabilities

/** While a browse handoff waits: only its tab, no navigation (`browse-handoff-remoto.md`, section 3). */
export const handoffCapabilities = {
  navigation: false,
  tabs: false,
  focus: true,
  control: true,
} as const satisfies Capabilities

/**
 * rev. 2026-11-07: `end` reasons a viewer of a browse handoff's resource receives when the handoff stops waiting. Since
 * rev. 2026-11-09 the resource stays (the session's tabs go on) and the message says so with `kept: true`. Other
 * resources keep ending with `ended`.
 */
export const handoffEndReasons = {
  completed: "handoff_completed",
  timeout: "handoff_timeout",
  cancelled: "handoff_cancelled",
  failed: "handoff_failed",
} as const

export const Capability = Schema.Literals(["view", "control"]).annotate({ identifier: "Resources.Capability" })
export type Capability = typeof Capability.Type

export interface Ticket extends Schema.Schema.Type<typeof Ticket> {}
export const Ticket = Schema.Struct({
  ticket: Schema.String,
  /** Epoch milliseconds; open the connection before this. Open connections outlive the ticket. */
  expiresAt: Schema.Number,
  /** Hub path relative to the server origin (`/resources/<encoded id>`); append `/snapshot`, `/stream`, `/input`. */
  path: Schema.String,
  /** Hub loopback port: clients on the Mac itself (simulators, tests) connect to `127.0.0.1:<port>` directly. */
  loopbackPort: Schema.Int,
}).annotate({ identifier: "Resources.Ticket" })

export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}
export const Snapshot = Schema.Struct({
  mime: Schema.Literals(["image/jpeg", "image/png"]),
  /** Base64 without a data URI prefix. */
  data: Schema.String,
  takenAt: Schema.Number,
  width: optional(Schema.Int),
  height: optional(Schema.Int),
}).annotate({ identifier: "Resources.Snapshot" })

export const Unavailable = Schema.Struct({
  /** rev. 2026-11-11: `busy` (`stop` while an agent uses it or Alexandre controls it). */
  reason: Schema.Literals(["not_found", "gone", "unsupported", "busy", "hub", "failed"]),
})

export const limits = {
  /** Alexandre's control expires after this long without input. */
  controlIdleMs: 120_000,
  /** Tickets must be redeemed within this window. */
  ticketMs: 60_000,
  agentRecentMs: 90_000,
  liveRecentMs: 600_000,
  snapshotMaxWidth: 1_600,
  /** Commands kept per resource for its history. */
  activityKept: 5,
  /** A command still open after this long (its end never arrived: a crash, a lost hook) no longer counts as use. */
  activityOpenMs: 30 * 60_000,
  activityCommandLength: 160,
  /** rev. 2026-11-18: commands older than this leave the history. */
  activityMaxAgeMs: 24 * 3_600_000,
  /** rev. 2026-11-18: an owner that has not used the resource for this long is no longer its owner. */
  ownerIdleMs: 12 * 3_600_000,
}

export const FocusInput = Schema.Struct({ id: ID }).annotate({ identifier: "Resources.FocusInput" })
export const FocusOutput = Schema.Struct({}).annotate({ identifier: "Resources.FocusOutput" })

const error = { unavailable: Schema.toStandardSchemaV1(Unavailable) }

export const Definition = Rpc.define({
  id: "custom.resources",
  methods: {
    /** Resources of one session family (by its root) or, without `sessionID`, every known resource. */
    list: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: optional(Schema.String) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ resources: Schema.Array(Resource) })),
      errors: error,
    },
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: ID })),
      output: Schema.toStandardSchemaV1(Resource),
      errors: error,
    },
    snapshot: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          id: ID,
          maxWidth: optional(Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: limits.snapshotMaxWidth }))),
        }),
      ),
      output: Schema.toStandardSchemaV1(Snapshot),
      errors: error,
    },
    /** A short view ticket for `/snapshot` and `/stream`. Control tickets come only from `control`. */
    ticket: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: ID })),
      output: Schema.toStandardSchemaV1(Ticket),
      errors: error,
    },
    /**
     * `take` gives Alexandre control (the agent's shell commands naming the resource are refused) and returns a
     * control ticket; `renew` returns a fresh control ticket; `release` hands control back and tells the session.
     */
    control: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ id: ID, action: Schema.Literals(["take", "renew", "release"]) }),
      ),
      output: Schema.toStandardSchemaV1(Schema.Struct({ resource: Resource, ticket: optional(Ticket) })),
      errors: error,
    },
    /**
     * rev. 2027-01-01: the direct path to a rig device that runs on this server's own machine and that the hub lists:
     * `view` gives a ticket to watch it here, `take` one to control it while the hub says Alexandre does (after the
     * hub's own `control` `take`), `release` ends that here (before the hub's `release`). `not_found` for any other
     * device, `unsupported` on the hub.
     */
    direct: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: ID, action: Schema.Literals(["view", "take", "release"]) })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ ticket: optional(Ticket) })),
      errors: error,
    },
    /**
     * rev. 2026-11-07 (`browse-handoff-remoto.md`): brings the resource's tab to the front of its window and that window
     * to the front of its browser, for "Abrir no Chrome" on the Mac. browse brings no tab forward, so it always answers
     * `unavailable`: `failed` for a resource with `capabilities.focus: true`, whose tab the Mac app then selects itself,
     * `unsupported` for any other and `not_found` once the resource is gone.
     */
    focus: {
      input: Schema.toStandardSchemaV1(FocusInput),
      output: Schema.toStandardSchemaV1(FocusOutput),
      errors: error,
    },
    /**
     * rev. 2026-11-11: shut an emulator down. Kept for older clients: always `unavailable` `unsupported`, since the rig
     * owns its devices.
     */
    stop: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: ID })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
      errors: error,
    },
    /** Removes a browse resource from the lists until an agent uses it again; `unsupported` for the rig's devices. */
    dismiss: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: ID })),
      output: Schema.toStandardSchemaV1(Schema.Struct({})),
      errors: error,
    },
  },
  events: {
    /** Something changed; clients reload `list`. `ids` is a hint, not a complete diff. */
    changed: { schema: Schema.toStandardSchemaV1(Schema.Struct({ ids: Schema.Array(Schema.String) })) },
  },
})

import path from "node:path"
import type { Plugin } from "@opencode/plugin/effect"
import type { ToolEditor } from "@opencode/plugin/effect/tool"
import { Agent } from "@opencode/schema/agent"
import { Form } from "@opencode/schema/form"
import { Model } from "@opencode/schema/model"
import { Permission } from "@opencode/schema/permission"
import { AbsolutePath, PositiveInt } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Tool } from "@opencode/schema/tool"
import { Clock, Effect, Option, Schema } from "effect"
import { archive } from "../archive/index.js"
import { Chats } from "../chats/rpc.js"
import type { Context } from "../context.js"
import { sharedHub } from "../live-activity/index.js"
import type { SessionProgress } from "../live-activity/tracker.js"
import { Master } from "../master/rpc.js"
import { identity } from "../instance/index.js"
import { Preferences } from "../preferences/rpc.js"
import {
  type Inventory,
  Progress,
  Summary,
  activity,
  attention,
  inventory,
  isQuestion,
  marksFrom,
  normalize,
  preferenceKey,
  preferenceSessionID,
  summary,
  terms,
  waitForFamily,
} from "./inventory.js"
import { type Identity, type Peer, callPeer, findPeer, peerSettings, peersVariable } from "./peers.js"
import { ReadInput, ReadOutput, readDescription, readSession, server, sessionMessageText } from "./read.js"
import { Sessions } from "./rpc.js"

export { attention, summary } from "./inventory.js"
export { ReadInput, ReadOutput, sessionMessageText } from "./read.js"

/** Mestra sessions are never targets, and only the Mestra's messages are tagged `custom.master`. */
const agentID = Master.agentID

const Limit = PositiveInt.check(Schema.isLessThanOrEqualTo(50))
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(12_000))
const Directory = AbsolutePath.check(Schema.isPattern(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/))
const SessionIDs = Schema.Array(Session.ID).check(Schema.isMinLength(1), Schema.isMaxLength(50))
const Hours = Schema.Number.check(Schema.isGreaterThan(0))
export const Target = Schema.Struct({ sessionID: Session.ID })
export const StatusInput = Schema.Struct({ ...Target.fields, server })
export const ListInput = Schema.Struct({
  state: Schema.optionalKey(Schema.Literals(["running", "needs-you", "idle"])),
  unread: Schema.optionalKey(Schema.Boolean),
  failed: Schema.optionalKey(Schema.Boolean),
  query: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description: "Words matched against title and project name, ignoring case and accents.",
  }),
  project: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description: "Project name or ID, as returned by the projects tool.",
  }),
  directory: Schema.optionalKey(Directory),
  sinceHours: Schema.optionalKey(Hours).annotate({ description: "Only sessions active in the last N hours." }),
  archived: Schema.optionalKey(Schema.Boolean).annotate({ description: "List archived sessions instead." }),
  limit: Schema.optionalKey(Limit),
  server,
})
export const ProjectsInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  limit: Schema.optionalKey(Limit),
})
export const SearchInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "Words that must all appear in the title or in one message, ignoring case and accents.",
  }),
  project: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  sinceHours: Schema.optionalKey(Hours),
  archived: Schema.optionalKey(Schema.Boolean).annotate({ description: "Also search archived sessions." }),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(20))),
  server,
})
export const SendInput = Schema.Struct({
  sessionID: Session.ID,
  text: Text,
  delivery: Schema.optionalKey(Schema.Literals(["steer", "queue"])),
  server,
})
export const CreateInput = Schema.Struct({
  directory: Schema.optionalKey(Directory).annotate({
    description: "Existing project directory. Omit to open a standalone chat outside any project.",
  }),
  worktree: Schema.optionalKey(
    Schema.Struct({
      branch: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w][\w./-]*$/))).annotate({
        description: "New branch created in the worktree. Without it the worktree starts on a detached HEAD.",
      }),
      name: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w][\w.-]*$/))).annotate({
        description: "Worktree folder name. Defaults to <repository>-<branch>, or a random name without branch.",
      }),
      from: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
        description: "Starting branch or commit; defaults to the project's current HEAD.",
      }),
    }),
  ).annotate({
    description:
      "Create a new Git worktree (and optionally a branch) of the project's repository and start the session inside it.",
  }),
  agent: Schema.optionalKey(Agent.ID),
  model: Schema.optionalKey(Model.Ref),
  title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  text: Text,
})
export const UpdateInput = Schema.Struct({
  sessionID: Session.ID,
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  model: Schema.optionalKey(Model.Ref),
  agent: Schema.optionalKey(Agent.ID),
  pinned: Schema.optionalKey(Schema.Boolean),
  notify: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Avisar ao terminar: push to his iPhone when the session's work ends successfully (questions, permissions and failures always notify).",
  }),
})
export const MarkReadInput = Schema.Struct({
  sessionIDs: Schema.optionalKey(SessionIDs),
  all: Schema.optionalKey(Schema.Literal(true)).annotate({ description: "Every unread or failed session." }),
})
export const ArchiveInput = Schema.Struct({ sessionIDs: SessionIDs })
export const RequestsInput = Schema.Struct({
  sessionID: Schema.optionalKey(Session.ID),
  limit: Schema.optionalKey(Limit),
})
export const AnswerInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("question"), sessionID: Session.ID, requestID: Form.ID, answer: Form.Answer }),
  Schema.Struct({
    type: Schema.Literal("permission"),
    sessionID: Session.ID,
    requestID: Permission.ID,
    allow: Schema.Boolean,
  }),
])
export const WaitInput = Schema.Struct({
  sessionID: Session.ID,
  timeoutSeconds: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(120))),
  server,
})
const Listed = Schema.Struct({ ...Summary.fields, lastActivityAgo: Schema.String })
const Costed = Schema.Struct({
  ...Listed.fields,
  cost: Schema.Number.annotate({ description: "USD, including subagents." }),
})
const Counts = Schema.Struct({
  total: Schema.Number,
  cost: Schema.Number.annotate({ description: "USD of the returned sessions, including subagents." }),
  needsYou: Schema.Number,
  running: Schema.Number,
  unread: Schema.Number,
  failed: Schema.Number,
})
const Field = Schema.Struct({
  key: Schema.String,
  type: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  required: Schema.optionalKey(Schema.Boolean),
  options: Schema.optionalKey(Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String }))),
  custom: Schema.optionalKey(Schema.Boolean),
  url: Schema.optionalKey(Schema.String),
})
const Owner = Schema.Struct({ sessionID: Session.ID, title: Schema.String })
const Request = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("question"),
    sessionID: Session.ID,
    id: Form.ID,
    session: Schema.String,
    subagent: Schema.optionalKey(Owner),
    title: Schema.String,
    fields: Schema.Array(Field),
  }),
  Schema.Struct({
    type: Schema.Literal("permission"),
    sessionID: Session.ID,
    id: Permission.ID,
    session: Schema.String,
    subagent: Schema.optionalKey(Owner),
    action: Schema.String,
    resources: Schema.Array(Schema.String),
  }),
])
const Status = Schema.Struct({
  ...Listed.fields,
  progress: Schema.optionalKey(
    Schema.Struct({
      ...Progress.fields,
      items: Schema.Array(
        Schema.Struct({
          content: Schema.String,
          status: Schema.Literals(["pending", "in_progress", "completed", "cancelled"]),
        }),
      ),
    }),
  ),
  cost: Schema.Number,
  tokens: TokenUsage.Info,
  branch: Schema.optionalKey(Schema.String),
  activeStep: Schema.optionalKey(SessionMessage.ID),
  activeTool: Schema.optionalKey(Schema.String),
  lastReply: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  filesChanged: Schema.optionalKey(Schema.Array(Schema.String)),
  backgroundShells: Schema.optionalKey(
    Schema.Array(Schema.Struct({ sessionID: Session.ID, command: Schema.optionalKey(Schema.String) })),
  ),
  subagents: Schema.optionalKey(
    Schema.Struct({ total: Schema.Number, cost: Schema.Number, running: Schema.Array(Owner) }),
  ),
})
const Changed = Schema.Struct({ sessionID: Session.ID, title: Schema.String })
const Skipped = Schema.Struct({ sessionID: Session.ID, title: Schema.String, reason: Schema.String })

/** Session control tools for every agent: `tools.sessions.<name>` in Code Mode. */
export const registerSessions = Effect.fn("Sessions.register")(function* (ctx: Context) {
  const preferences = ctx.rpc(Preferences.Definition)
  const chats = ctx.rpc(Chats.Definition)
  const peers = peerSettings()
  if (!peers) yield* Effect.logWarning(`${peersVariable} is not valid; no other server is reachable`)
  const context: SessionsContext = {
    session: ctx.session,
    job: ctx.job,
    request: ctx.request,
    message: ctx.message,
    permission: ctx.permission,
    vcs: ctx.vcs,
    worktree: ctx.worktree,
    model: ctx.model,
    agent: ctx.agent,
    preferences: {
      get: () => preferences.get({}),
      mutate: (intent) => preferences.mutate(intent).pipe(Effect.asVoid),
    },
    git: {
      createBranch: (directory, branch) =>
        Effect.tryPromise({
          try: async () => {
            const child = Bun.spawn(["git", "switch", "-c", branch], {
              cwd: directory,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "pipe",
            })
            const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
            if (code !== 0) throw new Error(stderr.trim() || `git switch -c ${branch} failed`)
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        }),
    },
    chats: {
      root: () =>
        chats.info({}).pipe(
          Effect.map((info) => info.root),
          Effect.orElseSucceed(() => undefined),
        ),
      allocate: () => chats.allocate({}),
      claim: (input) => chats.claim(input).pipe(Effect.asVoid),
      confirm: (input) => chats.confirm(input).pipe(Effect.asVoid),
    },
    progress: (sessionID, now) => sharedHub().progress(sessionID, now),
    peers: peers ?? [],
    server: () => identity(ctx.storage).pipe(Effect.map((self) => ({ id: self.instanceID, name: self.name }))),
  }
  yield* ctx.tool.transform((editor) => registerTools(editor, context))
  const tools = sessionTools(context)
  yield* ctx.rpc.register(Sessions.Definition, { call: (request) => answerPeer(tools, request) }).pipe(Effect.orDie)
})

export function available(models: readonly Model.Info[], ref: Model.Ref) {
  return models.some(
    (model) =>
      model.enabled !== false &&
      model.providerID === ref.providerID &&
      model.id === ref.id &&
      (ref.variant === undefined ||
        ref.variant === "default" ||
        model.variants.some((variant) => variant.id === ref.variant)),
  )
}

export const sessionToolNames = [
  "list",
  "projects",
  "status",
  "search",
  "send",
  "create",
  "update",
  "interrupt",
  "mark_read",
  "archive",
  "requests",
  "answer",
  "wait",
  "read",
]

/** Names before the `sessions` namespace (`tools.mestra.*`, `tools.opencode.session_read`), still in older transcripts. */
const formerNames: Record<string, string> = {
  sessions_list: "list",
  projects_list: "projects",
  session_status: "status",
  sessions_search: "search",
  session_send: "send",
  session_create: "create",
  session_update: "update",
  session_interrupt: "interrupt",
  session_mark_read: "mark_read",
  session_archive: "archive",
  requests_list: "requests",
  request_answer: "answer",
  session_wait: "wait",
  session_read: "read",
}

/**
 * The session tool behind a tool call name: `sessions.read` in Code Mode, the tool ID `sessions_read`, or a former
 * name such as `mestra.sessions_list` or `opencode.session_read`. A bare `read` is the native file tool.
 */
export function sessionTool(name: string) {
  const current = /^sessions[._](.+)$/.exec(name)?.[1]
  if (current) return sessionToolNames.find((tool) => tool === current)
  return formerNames[name.split(".").at(-1) ?? name]
}

type Allocation = { id: string; directory: AbsolutePath }

export type SessionsContext = {
  session: Pick<
    Plugin.Context["session"],
    | "get"
    | "scan"
    | "active"
    | "create"
    | "remove"
    | "prompt"
    | "interrupt"
    | "wait"
    | "view"
    | "update"
    | "move"
    | "switchModel"
    | "switchAgent"
    | "family"
  > & { form: Pick<Plugin.Context["session"]["form"], "reply"> }
  request: Plugin.Context["request"]
  job: Pick<Plugin.Context["job"], "background">
  message: Pick<Plugin.Context["message"], "list">
  permission: Pick<Plugin.Context["permission"], "reply">
  vcs: Pick<Plugin.Context["vcs"], "get">
  worktree: Pick<Plugin.Context["worktree"], "create" | "remove">
  model: Pick<Plugin.Context["model"], "list">
  agent: Pick<Plugin.Context["agent"], "list">
  preferences: {
    get: () => Effect.Effect<typeof Preferences.Profile.Type, unknown>
    mutate: (intent: typeof Preferences.Intent.Type) => Effect.Effect<void, unknown>
  }
  git: { createBranch: (directory: string, branch: string) => Effect.Effect<void, Error> }
  chats: {
    root: () => Effect.Effect<string | undefined>
    allocate: () => Effect.Effect<Allocation, unknown>
    claim: (input: Allocation & { sessionID: Session.ID }) => Effect.Effect<void, unknown>
    confirm: (input: Allocation & { sessionID: Session.ID }) => Effect.Effect<void, unknown>
  }
  /** A session's Progresso while it shows; absent in tests without the Live Activity hub. */
  progress?: (sessionID: string, now: number) => SessionProgress | undefined
  /** The other servers this one reaches, and who this one is. */
  peers: readonly Peer[]
  server: () => Effect.Effect<Identity>
}

const defaultWaitSeconds = 30
/** What routing needs of a call; the tool's own schema validates the rest where it runs. */
const Forwarded = Schema.StructWithRest(
  Schema.Struct({ server: Schema.optionalKey(Schema.String), timeoutSeconds: Schema.optionalKey(Schema.Number) }),
  [Schema.Record(Schema.String, Schema.Json)],
)

type SessionTool = {
  readonly name: string
  readonly description: string
  readonly input: ReturnType<typeof standard>
  readonly output: ReturnType<typeof standard>
  /** Runs here, or on the server the input names. */
  readonly execute: (input: unknown, caller: Caller) => Effect.Effect<unknown, unknown>
  /** Runs here for an agent of another server; absent in the tools that take no server. */
  readonly answer?: (input: unknown, caller: Caller) => Effect.Effect<unknown, unknown>
}

export function registerTools(editor: ToolEditor, ctx: SessionsContext) {
  editor.namespace({
    name: "sessions",
    description: "Alexandre's sessions: list, read, search, create, message, answer requests, mark read, archive.",
  })
  for (const tool of sessionTools(ctx))
    editor.add({
      name: tool.name,
      description: tool.description,
      // Keep validation and JSON Schema conversion in the bundled plugin's runtime.
      // Expose only Standard Schema so the host never interprets a foreign Effect AST.
      input: tool.input,
      output: tool.output,
      // The one session tool other agents use routinely (the apps' session mentions name it): always listed.
      options: { namespace: "sessions", codemode: true, ...(tool.name === "read" ? { pinned: true } : {}) },
      execute: (value, context) =>
        Effect.gen(function* () {
          const output = yield* tool.execute(value, yield* caller(ctx, context))
          return { output, content: JSON.stringify(output) }
        }).pipe(
          Effect.mapError((error) =>
            error instanceof Tool.Error ? error : new Tool.Error({ message: message(error), error }),
          ),
        ),
    })
}

/** A tool another server's agent called; what it refuses goes back as the answer. */
export function answerPeer(tools: readonly SessionTool[], request: Sessions.Call) {
  const tool = tools.find((item) => item.name === request.tool)
  if (!tool?.answer) return Effect.succeed({ ok: false as const, message: `No session tool ${request.tool} here` })
  return tool.answer(request.input, { origin: request.origin }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
    Effect.map((output) => ({ ok: true as const, output })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, message: message(error) })),
  )
}

export function sessionTools(ctx: SessionsContext) {
  const tools: SessionTool[] = []
  const snapshot = (self: Session.ID | undefined) =>
    inventory({
      session: ctx.session,
      job: ctx.job,
      request: ctx.request,
      marks: () =>
        ctx.preferences.get().pipe(
          Effect.map(marksFrom),
          Effect.orElseSucceed(() => ({ pinned: [], notify: [] })),
        ),
      chats: ctx.chats.root,
      ...(ctx.progress ? { progress: ctx.progress } : {}),
    }).pipe(Effect.map((value) => ({ ...value, rows: value.rows.filter((row) => row.session.id !== self) })))
  const add = <A, B>(
    name: string,
    description: string,
    input: Schema.Codec<A, unknown>,
    output: Schema.Codec<B, unknown>,
    run: (input: A, caller: Caller) => Effect.Effect<B, unknown>,
  ) => {
    const execute = (value: unknown, caller: Caller): Effect.Effect<unknown, unknown> =>
      Schema.decodeUnknownEffect(input)(value).pipe(Effect.flatMap((decoded) => run(decoded, caller)))
    tools.push({ name, description, input: standard(input), output: standard(output), execute })
    return execute
  }
  /** A tool that also runs on another server. What is asked there runs there, never one server further. */
  const addShared = <A extends { readonly server?: string }, B>(
    name: string,
    description: string,
    input: Schema.Codec<A, unknown>,
    output: Schema.Codec<B, unknown>,
    run: (input: A, caller: Caller) => Effect.Effect<B, unknown>,
  ) => {
    const answer = add(name, description, input, output, run)
    const tool = tools.pop()!
    tools.push({
      ...tool,
      answer,
      execute: (value, caller) =>
        Effect.gen(function* () {
          const request = yield* Schema.decodeUnknownEffect(Forwarded)(value)
          if (request.server === undefined) return yield* answer(value, caller)
          const self = yield* ctx.server()
          const peer = yield* findPeer(ctx.peers, self, request.server)
          if (!peer) return yield* answer(value, caller)
          const { server: _, ...rest } = request
          const origin = Object.fromEntries(
            Object.entries(caller.origin).map(([key, sender]) => [key, { ...sender, server: self }]),
          )
          const waiting = name === "wait" ? (request.timeoutSeconds ?? defaultWaitSeconds) * 1000 : 0
          const result = yield* callPeer(peer, { tool: name, input: rest, origin }, waiting + 30_000)
          return yield* Schema.decodeUnknownEffect(output)(result)
        }),
    })
  }
  addShared("read", readDescription, ReadInput, ReadOutput, (input) => readSession(ctx, input))
  addShared(
    "list",
    "List Alexandre's top-level sessions (never this one) with state, unread, failed and pending requests. Running includes subagents and background shells the family still waits on (backgroundRunning). Newest activity first; counts cover every match (default 20 rows, max 50).",
    ListInput,
    Schema.Struct({ counts: Counts, sessions: Schema.Array(Costed), truncated: Schema.Boolean }),
    (input, caller) =>
      Effect.gen(function* () {
        const value = yield* snapshot(caller.self)
        const now = yield* Clock.currentTimeMillis
        const project = input.project ? normalize(input.project) : undefined
        const words = input.query ? terms(input.query) : []
        const rows = value.rows
          .filter((row) => Boolean(row.session.time.archived) === (input.archived ?? false))
          .filter(
            (row) =>
              !input.directory ||
              row.session.location.directory === input.directory ||
              row.session.location.directory.startsWith(input.directory.replace(/\/$/, "") + "/"),
          )
          .filter((row) => input.sinceHours === undefined || activity(row) >= now - input.sinceHours * 3_600_000)
          .map((row) => summary(value, row))
          .filter((row) => !project || row.projectID === input.project || normalize(row.project).includes(project))
          .filter((row) => {
            const text = normalize(`${row.title} ${row.project}`)
            return words.every((word) => text.includes(word))
          })
          .filter((row) => !input.state || row.state === input.state)
          .filter((row) => input.unread === undefined || row.unread === input.unread)
          .filter((row) => input.failed === undefined || Boolean(row.failed) === input.failed)
        const selected = yield* Effect.forEach(
          rows.slice(0, input.limit ?? 20),
          (row) =>
            ctx.session.family({ sessionID: row.id }).pipe(
              Effect.map((members) => members.cost),
              Effect.orElseSucceed(() => 0),
              Effect.map((descendants) => ({
                ...row,
                lastActivityAgo: ago(now, row.lastActivity),
                cost: usd((value.rows.find((item) => item.session.id === row.id)?.session.cost ?? 0) + descendants),
              })),
            ),
          { concurrency: 8 },
        )
        const page = bounded(selected, selected.length)
        return {
          counts: {
            total: rows.length,
            cost: usd(page.data.reduce((total, row) => total + row.cost, 0)),
            needsYou: rows.filter((row) => row.state === "needs-you").length,
            running: rows.filter((row) => row.state === "running").length,
            unread: rows.filter((row) => row.unread).length,
            failed: rows.filter((row) => row.failed).length,
          },
          sessions: page.data,
          truncated: page.truncated || selected.length < rows.length,
        }
      }),
  )
  add(
    "projects",
    "List the projects Alexandre has sessions in: name, main directory, other worktree directories and session counts. Use it to turn a spoken project name into a directory.",
    ProjectsInput,
    Schema.Struct({
      projects: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          directory: AbsolutePath,
          worktrees: Schema.Array(AbsolutePath),
          sessions: Schema.Number,
          needsYou: Schema.Number,
          running: Schema.Number,
          unread: Schema.Number,
          lastActivityAgo: Schema.String,
        }),
      ),
      truncated: Schema.Boolean,
    }),
    (input, caller) =>
      Effect.gen(function* () {
        const value = yield* snapshot(caller.self)
        const now = yield* Clock.currentTimeMillis
        const words = input.query ? terms(input.query) : []
        const groups = Map.groupBy(value.rows, (row) => {
          const project = value.projects.get(row.session.projectID)
          return project?.chats ? "chats" : row.session.projectID
        })
        const projects = [...groups]
          .map(([id, rows]) => {
            const info = value.projects.get(rows[0]!.session.projectID)
            const open = rows.filter((row) => !row.session.time.archived).map((row) => summary(value, row))
            const directory = info?.chats
              ? path.dirname(path.dirname(info.directory))
              : (info?.directory ?? rows[0]!.session.location.directory)
            return {
              id,
              name: info?.name ?? path.basename(directory),
              directory: AbsolutePath.make(directory),
              worktrees: info?.chats ? [] : (info?.directories ?? []).filter((item) => item !== directory).slice(0, 8),
              sessions: open.length,
              needsYou: open.filter((row) => row.state === "needs-you").length,
              running: open.filter((row) => row.state === "running").length,
              unread: open.filter((row) => row.unread).length,
              last: Math.max(...rows.map(activity)),
            }
          })
          .filter((project) => words.every((word) => normalize(`${project.name} ${project.directory}`).includes(word)))
          .toSorted((a, b) => b.last - a.last)
          .map(({ last, ...project }) => ({ ...project, lastActivityAgo: ago(now, last) }))
        const page = bounded(projects, input.limit ?? 30)
        return { projects: page.data, truncated: page.truncated }
      }),
  )
  addShared(
    "status",
    "Read one top-level session in detail: state, unread/failed, last reply, last run error, running subagents, background shells the family still waits on (owner and command), active tool, branch, cost and tokens.",
    StatusInput,
    Status,
    (input, caller) => status(ctx, snapshot, input.sessionID, caller.self),
  )
  addShared(
    "search",
    "Search sessions by words in their title, project or conversation text (user and assistant messages). Scans the most recent sessions first; returns matching sessions with short snippets.",
    SearchInput,
    Schema.Struct({
      results: Schema.Array(
        Schema.Struct({
          sessionID: Session.ID,
          title: Schema.String,
          project: Schema.String,
          state: Schema.String,
          unread: Schema.Boolean,
          archived: Schema.optionalKey(Schema.Literal(true)),
          lastActivityAgo: Schema.String,
          matches: Schema.Array(Schema.Struct({ where: Schema.String, snippet: Schema.String })),
        }),
      ),
      scanned: Schema.Number,
      truncated: Schema.Boolean,
    }),
    (input, caller) =>
      Effect.gen(function* () {
        const value = yield* snapshot(caller.self)
        const now = yield* Clock.currentTimeMillis
        const words = terms(input.query)
        const project = input.project ? normalize(input.project) : undefined
        const candidates = value.rows
          .filter((row) => input.archived || !row.session.time.archived)
          .filter((row) => input.sinceHours === undefined || activity(row) >= now - input.sinceHours * 3_600_000)
          .map((row) => ({ row, info: summary(value, row) }))
          .filter(
            ({ info }) => !project || info.projectID === input.project || normalize(info.project).includes(project),
          )
          .slice(0, 150)
        const found = yield* Effect.forEach(
          candidates,
          ({ row, info }) =>
            Effect.gen(function* () {
              const heading = `${info.title} ${info.project}`
              const titleMatch = words.every((word) => normalize(heading).includes(word))
              const messages = yield* ctx.message
                .list({ sessionID: row.session.id, limit: 200, order: "desc" })
                .pipe(Effect.orElseSucceed(() => ({ data: [] as SessionMessage.Info[] })))
              const hits = messages.data
                .filter((message) => message.type === "user" || message.type === "assistant")
                .flatMap((message) => {
                  const text = sessionMessageText(message)
                  return words.every((word) => normalize(text).includes(word))
                    ? [{ where: message.type === "user" ? "pedido" : "resposta", snippet: snippet(text, words) }]
                    : []
                })
                .slice(0, 3)
              if (!titleMatch && hits.length === 0) return []
              return [
                {
                  sessionID: info.id,
                  title: info.title,
                  project: info.project,
                  state: info.state,
                  unread: info.unread,
                  ...(info.archived ? { archived: true as const } : {}),
                  lastActivityAgo: ago(now, info.lastActivity),
                  matches: titleMatch ? [{ where: "título", snippet: info.title }, ...hits] : hits,
                },
              ]
            }),
          { concurrency: 8 },
        )
        const page = bounded(found.flat(), input.limit ?? 10)
        return { results: page.data, scanned: candidates.length, truncated: page.truncated }
      }),
  )
  addShared(
    "send",
    "Send a user message to another top-level session, tagged with the sending session. steer (default) is admitted as soon as possible; queue waits for the current run. Returns admission, not completion.",
    SendInput,
    Schema.Struct({
      sessionID: Session.ID,
      messageID: SessionMessage.ID,
      delivery: Schema.Literals(["steer", "queue"]),
    }),
    (input, caller) =>
      Effect.gen(function* () {
        yield* requireTarget(ctx, input.sessionID, caller.self)
        const { server: _, ...prompt } = input
        const sent = yield* ctx.session.prompt({ ...prompt, metadata: caller.origin })
        return { sessionID: input.sessionID, messageID: sent.id, delivery: input.delivery ?? "steer" }
      }),
  )
  add(
    "create",
    "Create a top-level session and admit its first message. directory: an existing project directory (the projects tool); omit it for a standalone chat. worktree: first create a new Git worktree of that repository. agent and model default to the project's defaults; models must exist (use opencode.models).",
    CreateInput,
    Schema.Struct({
      sessionID: Session.ID,
      title: Schema.optionalKey(Schema.String),
      directory: AbsolutePath,
      worktree: Schema.optionalKey(AbsolutePath),
      branch: Schema.optionalKey(Schema.String),
      agent: Schema.optionalKey(Agent.ID),
      model: Schema.optionalKey(Model.Ref),
    }),
    (input, caller) =>
      Effect.gen(function* () {
        if (input.agent === agentID)
          return yield* Effect.fail(
            new Error("Mestra sessions are created by the app's master accessory, not by this tool"),
          )
        if (!input.directory && input.worktree) return yield* Effect.fail(new Error("A worktree needs a directory"))
        const model = input.model && modelRef(input.model)
        if (input.directory) yield* validateChoice(ctx, input.directory, { ...input, model })
        const allocation = input.directory ? undefined : yield* ctx.chats.allocate()
        const id = Session.ID.create()
        if (allocation) yield* ctx.chats.claim({ ...allocation, sessionID: id })
        const directory = input.directory ?? allocation!.directory
        if (!input.directory) yield* validateChoice(ctx, directory, { ...input, model })
        const created = yield* ctx.session.create({
          id,
          location: { directory },
          agent: input.agent,
          model,
          title: input.title,
        })
        if (allocation) yield* ctx.chats.confirm({ ...allocation, sessionID: id })
        const branch = input.worktree?.branch
        const name =
          input.worktree?.name ??
          (branch && input.directory ? `${path.basename(input.directory)}-${branch.replaceAll("/", "-")}` : undefined)
        const worktree = input.worktree
          ? yield* ctx.worktree
              .create({
                projectID: created.projectID,
                from: input.directory,
                ...(name ? { name } : {}),
                ...(input.worktree.from ? { branch: input.worktree.from } : {}),
              })
              .pipe(
                Effect.tap((result) =>
                  branch
                    ? ctx.git
                        .createBranch(result.directory, branch)
                        .pipe(
                          Effect.tapError(() =>
                            ctx.worktree
                              .remove({ projectID: created.projectID, directory: result.directory, force: true })
                              .pipe(Effect.ignore),
                          ),
                        )
                    : Effect.void,
                ),
                Effect.tap((result) => ctx.session.move({ sessionID: id, directory: result.directory })),
                Effect.tapError(() => ctx.session.remove({ sessionID: id }).pipe(Effect.ignore)),
                Effect.mapError(
                  (error) =>
                    new Error(
                      `Could not create the worktree (the session was not created): ${error instanceof Error ? error.message : String(error)}`,
                    ),
                ),
              )
          : undefined
        yield* ctx.session.prompt({ sessionID: id, text: input.text, metadata: caller.origin })
        const session = yield* ctx.session.get({ sessionID: id })
        return {
          sessionID: id,
          ...(session.title ? { title: session.title } : {}),
          directory: worktree?.directory ?? session.location.directory,
          ...(worktree ? { worktree: worktree.directory } : {}),
          ...(branch && worktree ? { branch } : {}),
          ...(session.agent ? { agent: session.agent } : {}),
          ...(session.model ? { model: session.model } : {}),
        }
      }),
  )
  add(
    "update",
    'Change a top-level session: title, model, agent, pinned or notify ("Avisar ao terminar", shared with the app lists like pins). Model and agent must exist in the session\'s project; the change applies from its next run.',
    UpdateInput,
    Schema.Struct({ sessionID: Session.ID, changed: Schema.Array(Schema.String) }),
    (input, caller) =>
      Effect.gen(function* () {
        const session = yield* requireTarget(ctx, input.sessionID, caller.self)
        const model = input.model && modelRef(input.model)
        yield* validateChoice(ctx, session.location.directory, { ...input, model })
        const changed: string[] = []
        if (input.title !== undefined) {
          yield* ctx.session.update({ sessionID: input.sessionID, title: input.title })
          changed.push("title")
        }
        if (model) {
          yield* ctx.session.switchModel({ sessionID: input.sessionID, model })
          changed.push("model")
        }
        if (input.agent) {
          yield* ctx.session.switchAgent({ sessionID: input.sessionID, agent: input.agent })
          changed.push("agent")
        }
        const marks = [
          ...(input.pinned === undefined ? [] : [["pinned", input.pinned] as const]),
          ...(input.notify === undefined ? [] : [["notify", input.notify] as const]),
        ]
        if (marks.length) {
          const profile = yield* ctx.preferences.get()
          for (const [mark, enabled] of marks) {
            const keys = mark === "pinned" ? profile.data.pinnedSessions : (profile.data.notifySessions ?? [])
            const targets = enabled
              ? [preferenceKey(input.sessionID)]
              : keys.filter((key) => preferenceSessionID(key) === input.sessionID)
            for (const key of targets)
              yield* ctx.preferences.mutate(
                mark === "pinned"
                  ? { type: "sidebar.pin", session: key, pinned: enabled }
                  : { type: "sidebar.notify", session: key, notify: enabled },
              )
            changed.push(mark)
          }
        }
        return { sessionID: input.sessionID, changed }
      }),
  )
  add(
    "interrupt",
    "Interrupt another top-level session's current run without confirmation. Does not remove messages or archive it.",
    Target,
    Schema.Struct({ sessionID: Session.ID }),
    (input, caller) =>
      Effect.gen(function* () {
        yield* requireTarget(ctx, input.sessionID, caller.self)
        yield* ctx.session.interrupt({ sessionID: input.sessionID, resume: false })
        return input
      }),
  )
  add(
    "mark_read",
    "Mark sessions as read, exactly like opening them in the app: clears unread and failed. Pass sessionIDs, or all: true for every unread or failed session.",
    MarkReadInput,
    Schema.Struct({ marked: Schema.Array(Changed), skipped: Schema.Array(Skipped) }),
    (input, caller) =>
      Effect.gen(function* () {
        if (!input.all === !input.sessionIDs) return yield* Effect.fail(new Error("Pass either sessionIDs or all"))
        const value = yield* snapshot(caller.self)
        const rows = input.all
          ? value.rows.filter((row) => {
              const flags = attention(row)
              return !row.session.time.archived && (flags.unreadAt !== undefined || flags.failed)
            })
          : yield* Effect.forEach(input.sessionIDs!, (sessionID) =>
              requireTarget(ctx, sessionID, caller.self).pipe(
                Effect.map((session) => value.rows.find((row) => row.session.id === sessionID) ?? { session }),
                Effect.catch((error) =>
                  Effect.succeed({ sessionID, reason: error instanceof Error ? error.message : String(error) }),
                ),
              ),
            )
        const results = yield* Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            if ("reason" in row) return { skipped: { sessionID: row.sessionID, title: "", reason: row.reason } }
            const title = row.session.title ?? "Sem título"
            const flags = attention(row)
            if (!row.session.time.idle || (flags.unreadAt === undefined && !flags.failed))
              return { skipped: { sessionID: row.session.id, title, reason: "already read" } }
            yield* ctx.session.view({ sessionID: row.session.id, idle: row.session.time.idle })
            return { marked: { sessionID: row.session.id, title } }
          }),
        )
        return {
          marked: results.flatMap((item) => (item.marked ? [item.marked] : [])),
          skipped: results.flatMap((item) => (item.skipped ? [item.skipped] : [])),
        }
      }),
  )
  add(
    "archive",
    "Archive top-level sessions with their subagents, like the app's archive: interrupts anything running and hides them from lists. There is no unarchive; transcripts stay readable.",
    ArchiveInput,
    Schema.Struct({ archived: Schema.Array(Changed), skipped: Schema.Array(Skipped) }),
    (input, caller) =>
      Effect.gen(function* () {
        const results = yield* Effect.forEach(input.sessionIDs, (sessionID) =>
          requireTarget(ctx, sessionID, caller.self).pipe(
            Effect.tap((session) => archive(ctx.session, { sessionID: session.id })),
            Effect.map((session) => ({ archived: { sessionID, title: session.title ?? "Sem título" } })),
            Effect.catch((error) =>
              Effect.succeed({
                skipped: { sessionID, title: "", reason: error instanceof Error ? error.message : String(error) },
              }),
            ),
          ),
        )
        return {
          archived: results.flatMap((item) => ("archived" in item ? [item.archived] : [])),
          skipped: results.flatMap((item) => ("skipped" in item ? [item.skipped] : [])),
        }
      }),
  )
  add(
    "requests",
    "List pending questions and permissions of top-level sessions and their subagents (subagent tells which one). Answer one with the answer tool, using the returned sessionID, id, field keys and option values.",
    RequestsInput,
    Schema.Struct({ requests: Schema.Array(Request), truncated: Schema.Boolean }),
    (input, caller) =>
      Effect.gen(function* () {
        if (input.sessionID) yield* requireTarget(ctx, input.sessionID, caller.self)
        const value = yield* snapshot(caller.self)
        const roots = new Map<string, Session.Info>(
          value.rows
            .filter((row) => !row.session.time.archived)
            .filter((row) => !input.sessionID || row.session.id === input.sessionID)
            .map((row) => [row.session.id, row.session] as const),
        )
        const owner = (sessionID: string) => {
          const root = roots.get(value.roots.get(sessionID) ?? sessionID)
          return root ? { root, child: root.id === sessionID ? undefined : sessionID } : undefined
        }
        const titles = new Map<string, string>()
        const describe = Effect.fn(function* (found: { root: Session.Info; child?: string }) {
          if (!found.child) return { session: found.root.title ?? "Sem título" }
          const child = found.child
          const title =
            titles.get(child) ??
            (yield* ctx.session.get({ sessionID: Session.ID.make(child) }).pipe(
              Effect.map((session) => session.title ?? "Subagente"),
              Effect.orElseSucceed(() => "Subagente"),
            ))
          titles.set(child, title)
          return {
            session: found.root.title ?? "Sem título",
            subagent: { sessionID: Session.ID.make(child), title },
          }
        })
        const permissions = yield* Effect.forEach(
          value.pending.flatMap((item) => item.permissions),
          (request) =>
            Effect.gen(function* () {
              const found = owner(request.sessionID)
              if (!found) return []
              return [
                {
                  type: "permission" as const,
                  sessionID: Session.ID.make(request.sessionID),
                  id: request.id,
                  ...(yield* describe(found)),
                  action: request.action,
                  resources: request.resources,
                },
              ]
            }),
        )
        const questions = yield* Effect.forEach(
          value.pending.flatMap((item) => item.forms).filter(isQuestion),
          (form) =>
            Effect.gen(function* () {
              const found = owner(form.sessionID)
              if (!found) return []
              return [
                {
                  type: "question" as const,
                  sessionID: Session.ID.make(form.sessionID),
                  id: form.id,
                  ...(yield* describe(found)),
                  title: form.title,
                  fields: form.fields.map(compactField),
                },
              ]
            }),
        )
        const page = bounded([...permissions.flat(), ...questions.flat()], input.limit ?? 20)
        return { requests: page.data, truncated: page.truncated }
      }),
  )
  add(
    "answer",
    "Answer a pending question (answer: field key → value; multiselect takes an array) or allow/deny a permission once. sessionID is the request's own session, as listed by the requests tool. Never changes permanent permission rules.",
    AnswerInput,
    Schema.Struct({ answered: Schema.Boolean }),
    (input, caller) =>
      Effect.gen(function* () {
        yield* requireOwner(ctx, input.sessionID, caller.self)
        const pending = yield* ctx.request.pending()
        if (input.type === "permission") {
          if (
            !pending.some((item) =>
              item.permissions.some(
                (request) => request.sessionID === input.sessionID && request.id === input.requestID,
              ),
            )
          )
            return yield* Effect.fail(new Error("Pending permission not found"))
          yield* ctx.permission.reply({
            sessionID: input.sessionID,
            requestID: input.requestID,
            decision: input.allow ? "once" : "reject",
          })
          return { answered: true }
        }
        if (
          !pending.some((item) =>
            item.forms.some(
              (form) => form.sessionID === input.sessionID && form.id === input.requestID && isQuestion(form),
            ),
          )
        )
          return yield* Effect.fail(new Error("Pending question not found"))
        yield* ctx.session.form.reply({ sessionID: input.sessionID, formID: input.requestID, answer: input.answer })
        return { answered: true }
      }),
  )
  addShared(
    "wait",
    "Wait until another top-level session and its descendants stop executing and no background shell the family waits on remains, or the timeout ends (default 30s, max 120s). Returns status with the last reply; a timeout does not interrupt the family.",
    WaitInput,
    Schema.Struct({ timedOut: Schema.Boolean, session: Status }),
    (input, caller) =>
      Effect.gen(function* () {
        yield* requireTarget(ctx, input.sessionID, caller.self)
        const waited = yield* waitForFamily(ctx, input.sessionID).pipe(
          Effect.timeoutOption((input.timeoutSeconds ?? defaultWaitSeconds) * 1000),
        )
        return {
          timedOut: Option.isNone(waited),
          session: yield* status(ctx, snapshot, input.sessionID, caller.self),
        }
      }),
  )
  return tools
}

/**
 * Who runs a tool: `self` is its top-level session, which it never controls, absent when the caller lives on another
 * server; `origin` tags the messages it sends.
 */
export type Caller = { readonly self?: Session.ID; readonly origin: Sessions.Call["origin"] }

/**
 * Any agent may use these tools. A subagent acts for its top-level session, so that whole family counts as the
 * caller. Only the Mestra's messages carry `custom.master`, which the apps show as "Sessão mestra".
 */
const caller = Effect.fn("Sessions.caller")(function* (
  ctx: Pick<SessionsContext, "session">,
  context: Pick<Tool.Context, "agent" | "sessionID">,
) {
  const root = yield* topLevel(ctx, context.sessionID)
  return {
    self: root.id,
    origin: origin(context),
  }
})

export function origin(context: Pick<Tool.Context, "agent" | "sessionID">): Sessions.Call["origin"] {
  return context.agent === agentID
    ? { "custom.master": { sessionID: context.sessionID } }
    : { "custom.sender": { sessionID: context.sessionID, agent: context.agent } }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function bounded<A>(items: readonly A[], limit: number) {
  const page = items.slice(0, limit).reduce<{ data: A[]; size: number; full: boolean }>(
    (result, item) => {
      if (result.full) return result
      const size = result.size + JSON.stringify(item).length
      if (size > 20_000) return { ...result, full: true }
      return { data: [...result.data, item], size, full: false }
    },
    { data: [], size: 0, full: false },
  )
  return { data: page.data, truncated: page.data.length < items.length }
}

function standard<A>(schema: Schema.Codec<A, unknown>) {
  return {
    "~standard": {
      ...Schema.toStandardSchemaV1(schema)["~standard"],
      ...Schema.toStandardJSONSchemaV1(schema)["~standard"],
    },
  }
}

function usd(value: number) {
  return Math.round(value * 100) / 100
}

/** Relative age in pt-BR, so answers never do epoch arithmetic. */
export function ago(now: number, at: number) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return "agora"
  if (minutes < 60) return `há ${minutes} min`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `há ${hours} h`
  const days = Math.round(hours / 24)
  return days === 1 ? "há 1 dia" : `há ${days} dias`
}

function snippet(text: string, words: readonly string[]) {
  const flat = text.replace(/\s+/g, " ").trim()
  const index = Math.max(0, normalize(flat).indexOf(words[0] ?? ""))
  const start = Math.max(0, index - 120)
  return (start > 0 ? "…" : "") + flat.slice(start, start + 300) + (start + 300 < flat.length ? "…" : "")
}

function compactField(field: Form.Field) {
  return {
    key: field.key,
    type: field.type,
    ...(field.title ? { title: field.title } : {}),
    ...(field.description ? { description: field.description } : {}),
    ...(field.type !== "external" && field.required ? { required: true } : {}),
    ...((field.type === "string" || field.type === "multiselect") && field.options
      ? { options: field.options.map((option) => ({ value: option.value, label: option.label })) }
      : {}),
    ...((field.type === "string" || field.type === "multiselect") && field.custom ? { custom: true } : {}),
    ...(field.type === "external" ? { url: field.url } : {}),
  }
}

function requireTarget(ctx: Pick<SessionsContext, "session">, sessionID: Session.ID, self?: Session.ID) {
  return ctx.session.get({ sessionID }).pipe(
    Effect.flatMap((session) => {
      const reason =
        session.id === self
          ? "it is the calling session"
          : session.agent === agentID
            ? "it is a Mestra session"
            : session.parentID
              ? "it is a subagent; use its top-level session"
              : session.time.archived
                ? "it is archived"
                : undefined
      return reason
        ? Effect.fail(new Error(`Session ${session.title ?? session.id} cannot be controlled: ${reason}`))
        : Effect.succeed(session)
    }),
  )
}

/** A request owner may be a subagent; its top-level ancestor must be a controllable session. */
const requireOwner = Effect.fn("Sessions.requireOwner")(function* (
  ctx: Pick<SessionsContext, "session">,
  sessionID: Session.ID,
  self: Session.ID | undefined,
) {
  return yield* requireTarget(ctx, (yield* topLevel(ctx, sessionID)).id, self)
})

const topLevel = Effect.fn("Sessions.topLevel")(function* (
  ctx: Pick<SessionsContext, "session">,
  sessionID: Session.ID,
) {
  let current = yield* ctx.session.get({ sessionID })
  for (let depth = 0; current.parentID && depth < 32; depth++)
    current = yield* ctx.session.get({ sessionID: current.parentID })
  if (current.parentID) return yield* Effect.fail(new Error("Session ancestry is too deep"))
  return current
})

/** The models tool lists IDs as "provider/model"; accept that form in the model ID too. */
export function modelRef(ref: Model.Ref): Model.Ref {
  const prefix = `${ref.providerID}/`
  return ref.id.startsWith(prefix) ? { ...ref, id: Model.ID.make(ref.id.slice(prefix.length)) } : ref
}

/** Rejects a model or agent that does not exist in the target directory, with the closest names. */
const validateChoice = Effect.fn("Sessions.validateChoice")(function* (
  ctx: Pick<SessionsContext, "model" | "agent">,
  directory: string,
  input: { readonly model?: Model.Ref; readonly agent?: Agent.ID },
) {
  if (input.model) {
    const ref = input.model
    const models = (yield* ctx.model.list({ location: { directory } })).data
    if (!available(models, ref)) {
      const near = models
        .filter((model) => model.enabled !== false && model.id.includes(ref.id.split("-")[0] ?? ref.id))
        .slice(0, 8)
        .map(
          (model) =>
            `${model.providerID}/${model.id}${model.variants.length ? ` (${model.variants.map((variant) => variant.id).join(", ")})` : ""}`,
        )
      return yield* Effect.fail(
        new Error(
          `Model ${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""} is not available. Use the models tool.${near.length ? ` Similar: ${near.join("; ")}` : ""}`,
        ),
      )
    }
  }
  if (input.agent) {
    const agents = (yield* ctx.agent.list({ location: { directory } })).data
    const agent = agents.find((item) => item.id === input.agent)
    if (!agent || agent.mode === "subagent" || agent.id === agentID)
      return yield* Effect.fail(
        new Error(
          `Agent ${input.agent} cannot run a session here. Available: ${agents
            .filter((item) => item.mode !== "subagent" && item.id !== agentID)
            .map((item) => item.id)
            .join(", ")}`,
        ),
      )
  }
})

const status = Effect.fn("Sessions.status")(function* (
  ctx: SessionsContext,
  snapshot: (self: Session.ID | undefined) => Effect.Effect<Inventory, unknown>,
  sessionID: Session.ID,
  self: Session.ID | undefined,
) {
  const session = yield* requireTarget(ctx, sessionID, self)
  const value = yield* snapshot(self)
  const now = yield* Clock.currentTimeMillis
  const row = value.rows.find((item) => item.session.id === sessionID) ?? { session }
  const messages = yield* ctx.message.list({ sessionID, limit: 100, order: "desc" })
  const step = value.active[sessionID]
    ? messages.data.find((message) => message.type === "assistant" && !message.time.completed)
    : undefined
  const tool =
    step?.type === "assistant"
      ? step.content.findLast((part) => part.type === "tool" && part.state.status === "running")
      : undefined
  const reply = messages.data.find(
    (message) =>
      message.type === "assistant" && message.content.some((part) => part.type === "text" && part.text.trim()),
  )
  const lastIdle = messages.data.find((message) => message.type === "idle")
  const vcs = yield* ctx.vcs
    .get({ location: { directory: session.location.directory } })
    .pipe(Effect.catch(() => Effect.succeed(undefined)))
  const members = yield* ctx.session.family({ sessionID }).pipe(Effect.orElseSucceed(() => undefined))
  const { progress: _, ...listed } = summary(value, row)
  const progress = value.progress(sessionID)
  const shells = value.background.get(sessionID)
  return {
    ...listed,
    ...(shells
      ? {
          backgroundShells: shells.map((job) => ({
            sessionID: job.sessionID,
            ...(job.title ? { command: job.title.slice(0, 200) } : {}),
          })),
        }
      : {}),
    // The whole list, so Mestra can answer what is done and what is left.
    ...(progress
      ? { progress: { done: progress.done, total: progress.total, current: progress.current, items: progress.todos } }
      : {}),
    lastActivityAgo: ago(now, listed.lastActivity),
    cost: usd(session.cost + (members?.cost ?? 0)),
    tokens: session.tokens,
    ...(vcs?.data.branch?.current ? { branch: vcs.data.branch.current } : {}),
    ...(step ? { activeStep: step.id } : {}),
    ...(tool?.type === "tool" ? { activeTool: tool.name } : {}),
    ...(reply?.type === "assistant"
      ? {
          lastReply: tail(reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"), 1500),
        }
      : {}),
    ...(changedFiles(messages.data).length ? { filesChanged: changedFiles(messages.data) } : {}),
    ...(lastIdle?.type === "idle" && lastIdle.outcome === "failed"
      ? { error: lastIdle.error?.message ?? "A execução falhou sem mensagem de erro" }
      : {}),
    ...(members && members.count > 0
      ? {
          subagents: {
            total: members.count,
            cost: members.cost,
            running: members.active
              .filter((member) => member.id !== sessionID)
              .map((member) => ({ sessionID: member.id, title: member.title ?? "Subagente" })),
          },
        }
      : {}),
  }
})

/** Files touched by edit, write and patch tools in the recent messages, newest first. */
function changedFiles(messages: readonly SessionMessage.Info[]) {
  const decode = Schema.decodeUnknownOption(
    Schema.Struct({ files: Schema.Array(Schema.Struct({ file: Schema.String })) }),
  )
  return [
    ...new Set(
      messages.flatMap((message) =>
        message.type === "assistant"
          ? message.content.flatMap((part) => {
              if (part.type !== "tool" || part.state.status !== "completed") return []
              const decoded = decode(part.state.metadata)
              return decoded._tag === "Some" ? decoded.value.files.map((file) => file.file) : []
            })
          : [],
      ),
    ),
  ].slice(0, 20)
}

/** Keeps the end of a long reply, where agents usually conclude. */
function tail(text: string, size: number) {
  return text.length <= size ? text : "…" + text.slice(text.length - size)
}

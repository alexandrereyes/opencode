import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { Model } from "@opencode/schema/model"
import { optional } from "@opencode/schema/schema"
import { Tool } from "@opencode/schema/tool"
import { Clock, Deferred, Duration, Effect, Exit, Option, Schema, Semaphore, Stream } from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import type { Context } from "../context.js"
import { joinAudio } from "./audio.js"
import { type Block, type ConnectorError, type Route, limits, offered, upload, view } from "./connector.js"

export const toolName = "video_view"

const uploadsKey = "video:uploads"
/** The proxy whose apps server was last found offering the video tool. */
const connectorKey = "video:connector"

export const defaults = {
  /** A proxy or account without the connector is asked again this often. */
  retry: Duration.minutes(5),
  /** Sessions whose model and proxy headers are remembered, and uploads kept for reuse. */
  sessions: 1_000,
  uploads: 200,
}

/**
 * The headers by which the proxy tells one conversation from another, in the order it reads them. An upload and a
 * connector call must carry the ones the conversation's own requests carry, or the proxy may serve them with another
 * account, which cannot read the file. This is the only place that names them.
 */
const sessionHeaders = [
  "x-session-affinity",
  "x-opencode-session",
  "x-session-id",
  "x-opencode-session-id",
  "session-id",
]

export const description = [
  "Watch and listen to a video file stored on this machine. Returns frames sampled from the video as images, each preceded by its time, and, when this conversation's model can hear, the audio of the same stretch.",
  "Use it whenever an answer depends on what a video shows or says and the video is given as a file path, including a file the user attached that arrives as a path instead of as media.",
  "Accepts MP4, MOV and WebM files up to 512 MB and refuses anything else. The first call for a file uploads it to the storage of the account that serves this conversation, where it stays for seven days; later calls reuse that upload.",
  "Each call covers one window of the video and returns one page of it. The first text block is JSON with the video's duration, dimensions, frame rate, whether it has audio, the window and next_cursor. While next_cursor is not null, more of the window remains: call again with the same arguments plus cursor set to that value.",
  "Start with a sparse, low-resolution pass over the whole video, then go back to the stretches that matter with a narrower window, a higher fps or a higher resolution.",
  "A page carries more audio the fewer frames come with it, so to follow speech that lasts longer than half a minute, ask for the audio on its own or with sparse frames.",
  "The conversation keeps only the few most recent pieces of audio: once a later result brings more audio, earlier audio can no longer be heard. So whenever a result brings audio you need, write what it says in your reply before making the next call, and answer from those notes instead of requesting the same audio again.",
].join(" ")

export const Input = Schema.Struct({
  path: Schema.String.annotate({
    description: "Path of the video file, absolute or relative to the working directory, exactly as it was given.",
  }),
  start: optional(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Inclusive start of the window, in seconds. Defaults to 0.",
    }),
  ),
  end: optional(
    Schema.Number.check(Schema.isGreaterThan(0)).annotate({
      description: "Exclusive end of the window, in seconds, after start. Defaults to up to ten minutes after start.",
    }),
  ),
  fps: optional(
    Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(60)).annotate({
      description:
        "Frames sampled per second of video, above 0 and at most 60. Defaults to 1. Below 1 it samples sparsely: 0.2 is one frame every five seconds.",
    }),
  ),
  resolution: optional(
    Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 2048 })).annotate({
      description:
        "Longest allowed short side of each frame, in pixels, from 16 to 2048. Defaults to 360. Small frames cost less and suit an overview; larger ones are needed to read text or see small details.",
    }),
  ),
  modalities: optional(
    Schema.Array(Schema.Literals(["frames", "audio"])).annotate({
      description:
        "What to return: frames, audio or both, each at most once. Omit it to get everything this conversation's model can take in. An empty list returns only the video's metadata.",
    }),
  ),
  cursor: optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(96)).annotate({
      description: "next_cursor from the previous page of the same window. Keep every other argument unchanged.",
    }),
  ),
})
export type Input = typeof Input.Type

export const deafNote =
  "This conversation's model cannot hear audio, so the audio track was not requested: nothing said or heard in the video is known. Say so if the answer depends on it."

const Uploads = Schema.Array(
  Schema.Struct({
    /** The conversation the proxy served the upload for; another one may be on an account that cannot read it. */
    session: Schema.String,
    path: Schema.String,
    size: Schema.Number,
    modified: Schema.Number,
    fileID: Schema.String,
    expiresAt: Schema.Number,
  }),
)
type Uploaded = (typeof Uploads.Type)[number]
const decodeUploads = (value: Schema.Json | undefined) =>
  Option.getOrElse(Schema.decodeUnknownOption(Uploads)(value ?? []), (): typeof Uploads.Type => [])
const encodeUploads = Schema.encodeSync(Uploads)

export type VideoContext = {
  /** The proxy's root URL, without a trailing slash. */
  url: string
  /** The Location of this plugin instance; relative paths are read from it. */
  directory: string
  storage: Pick<Context["storage"], "get" | "update">
  permission: Pick<Context["permission"], "assert">
  /** The catalog, read for what each model takes as input. */
  model: {
    readonly list: () => Effect.Effect<
      { readonly data: ReadonlyArray<Pick<Model.Info, "providerID" | "id" | "capabilities">> },
      unknown
    >
  }
}

type Call = Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">

declare global {
  var opencodeCustomVideoProbes:
    | Map<string, { readonly at: number; readonly answer: Deferred.Deferred<boolean> }>
    | undefined
}

/**
 * Looks for the connector that are under way, and recent ones that found none. A global slot, not module scope: the
 * plugin loader evaluates this module again for every Location, and one look serves them all instead of one tool
 * list per Location.
 */
function probes() {
  globalThis.opencodeCustomVideoProbes ??= new Map()
  return globalThis.opencodeCustomVideoProbes
}

/**
 * Whether the proxy's apps server offers the video tool. Locations asking together share one look, and a no, or a
 * proxy that did not answer, stands for `retry`. Never fails.
 */
export const available = Effect.fn("Video.available")(function* (url: string, retry: Duration.Input = defaults.retry) {
  const now = yield* Clock.currentTimeMillis
  const known = probes().get(url)
  if (known) {
    const answer = yield* Deferred.await(known.answer)
    if (answer || now - known.at < Duration.toMillis(Duration.fromInputUnsafe(retry))) return answer
  }
  const answer = Deferred.makeUnsafe<boolean>()
  probes().set(url, { at: now, answer })
  return yield* offered({ url, headers: {} }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.catch((error) =>
      Effect.as(Effect.logDebug("Video connector unavailable", { reason: error.message }), false),
    ),
    // An interrupted look answers no, so a Location waiting on it asks again instead of waiting forever.
    Effect.onExit((exit) => Deferred.done(answer, Exit.isSuccess(exit) ? exit : Exit.succeed(false))),
    Effect.tap((found) => Effect.sync(() => found && probes().delete(url))),
  )
})

export const registerVideo = Effect.fn("Video.register")(function* (ctx: Context) {
  const url = (process.env.OPENCODE_LLM_PROXY_URL ?? "").trim().replace(/\/+$/, "")
  if (!url) return
  const video = makeVideo({
    url,
    directory: ctx.location.directory,
    storage: ctx.storage,
    permission: ctx.permission,
    model: ctx.model,
  })
  yield* ctx.session.hook("context", video.gate)
  yield* ctx.session.hook("compaction", video.gate)
  yield* ctx.session.hook("generate", video.gate)
  yield* ctx.session.hook("model.request", video.route)
  yield* ctx.event.subscribe({ types: ["model.updated"] }).pipe(
    Stream.runForEach(() => video.forgetModels),
    Effect.ignore,
    Effect.forkScoped({ startImmediately: true }),
  )
  // The tool appears once the connector is known; nothing waits for it, and requests made before simply lack it.
  yield* video.ready.pipe(Effect.andThen(ctx.tool.transform((editor) => editor.add(video.tool))), Effect.forkScoped)
})

export function makeVideo(ctx: VideoContext) {
  /** What the conversation's own requests showed: the model that asks and the headers the proxy knows it by. */
  const sessions = new Map<string, { readonly model?: Model.Ref; readonly headers?: Record<string, string> }>()
  const inputs = new Map<string, ReadonlyArray<string> | undefined>()
  const sending = Semaphore.makeUnsafe(1)

  const remember = (sessionID: string, patch: { model?: Model.Ref; headers?: Record<string, string> }) => {
    const next = { ...sessions.get(sessionID), ...patch }
    sessions.delete(sessionID)
    sessions.set(sessionID, next)
    if (sessions.size > defaults.sessions) sessions.delete(sessions.keys().next().value!)
  }

  /** The input kinds a model takes, or undefined for a model the catalog does not list. */
  const modelInputs = Effect.fnUntraced(function* (model: Model.Ref) {
    const key = `${model.providerID}/${model.id}`
    if (inputs.has(key)) return inputs.get(key)
    const found = (yield* ctx.model.list().pipe(
      Effect.map((result) => result.data),
      Effect.orElseSucceed(() => []),
    )).find((item) => item.providerID === model.providerID && item.id === model.id)?.capabilities.input
    // An unlisted model may still be loading, so only an answer is kept.
    if (found) inputs.set(key, found)
    return found
  })

  /** Keeps the tool out of requests whose model cannot see images, and notes which model the conversation uses. */
  const gate = Effect.fnUntraced(function* (event: SessionHooks["context" | "compaction" | "generate"]) {
    remember(event.sessionID, { model: event.model })
    if (!(toolName in event.tools)) return
    const takes = yield* modelInputs(event.model)
    if (takes && !takes.includes("image")) delete event.tools[toolName]
  })

  const route = (event: SessionHooks["model.request"]) =>
    Effect.sync(() => {
      const headers = Object.fromEntries(
        Object.entries(event.headers).filter(([name]) => sessionHeaders.includes(name.toLowerCase())),
      )
      if (Object.keys(headers).length > 0) remember(event.sessionID, { headers })
    })

  /** The proxy route of a conversation; one that never made a request is known by its own ID. */
  const routeOf = (sessionID: string) => {
    const headers = sessions.get(sessionID)?.headers ?? {
      "x-session-affinity": sessionID,
      "x-opencode-session-id": sessionID,
    }
    const lower = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))
    return {
      route: { url: ctx.url, headers } satisfies Route,
      session: sessionHeaders.flatMap((name) => (lower[name] ? [lower[name]] : []))[0] ?? sessionID,
    }
  }

  const hears = Effect.fnUntraced(function* (sessionID: string) {
    const model = sessions.get(sessionID)?.model
    return model !== undefined && ((yield* modelInputs(model))?.includes("audio") ?? false)
  })

  const execute = Effect.fn("Video.execute")(function* (input: Input, call: Call) {
    const file = yield* inspect(path.resolve(ctx.directory, input.path.replace(/^~(?=\/)/, os.homedir())))
    yield* ctx.permission.assert({
      sessionID: call.sessionID,
      agent: call.agent,
      action: toolName,
      resources: [file.path],
      save: ["*"],
      source: { type: "tool", messageID: call.messageID, id: call.id },
    })
    const audible = yield* hears(call.sessionID)
    const wanted = input.modalities ?? ["frames", "audio"]
    const { route, session } = routeOf(call.sessionID)
    const args = {
      ...(input.start === undefined ? {} : { start: input.start }),
      ...(input.end === undefined ? {} : { end: input.end }),
      ...(input.fps === undefined ? {} : { fps: input.fps }),
      ...(input.resolution === undefined ? {} : { resolution: input.resolution }),
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      modalities: wanted.filter((item, index) => wanted.indexOf(item) === index && (item !== "audio" || audible)),
    }
    const watch = (fileID: string) => view(route, { source_ref: `sediment://${fileID}`, ...args })
    // A file the connector cannot read may have expired or belong to another account: it is sent once more.
    const attempt = (again: boolean): Effect.Effect<ReadonlyArray<Block>, ConnectorError, HttpClient.HttpClient> =>
      located(route, session, file).pipe(
        Effect.flatMap((sent) =>
          watch(sent.fileID).pipe(
            Effect.catchIf(
              (error) => error.kind === "rejected" && !error.parameters,
              (error) =>
                forget(sent.fileID).pipe(Effect.andThen(sent.reused && again ? attempt(false) : Effect.fail(error))),
            ),
          ),
        ),
      )
    const blocks = yield* attempt(true).pipe(
      Effect.tapError((error) => (error.kind === "missing" ? lost : Effect.void)),
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(failure),
    )
    return {
      content: [
        // One audio per page where the pieces allow it: the core keeps only a few audio items of a conversation.
        ...joinAudio(blocks).map((block) =>
          block.type === "text"
            ? { type: "text" as const, text: block.text }
            : { type: "file" as const, uri: `data:${block.mime};base64,${block.data}`, mime: block.mime },
        ),
        ...(wanted.includes("audio") && !audible ? [{ type: "text" as const, text: deafNote }] : []),
      ],
    }
  })

  /** The upload of this exact file for this conversation, reused while it lasts; one upload at a time. */
  const located = (route: Route, session: string, file: Inspected) =>
    sending.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const known = decodeUploads(yield* ctx.storage.get(uploadsKey)).find(
          (item) => same(item, session, file) && item.expiresAt > now,
        )
        if (known) return { fileID: known.fileID, reused: true }
        const fileID = yield* upload(route, { path: file.path, name: path.basename(file.path), size: file.size })
        const entry = {
          session,
          path: file.path,
          size: file.size,
          modified: file.modified,
          fileID,
          expiresAt: now + Duration.toMillis(limits.uploadLifetime),
        }
        yield* ctx.storage.update(uploadsKey, (current) => [
          encodeUploads(
            [
              entry,
              ...decodeUploads(current).filter((item) => item.expiresAt > now && !same(item, session, file)),
            ].slice(0, defaults.uploads),
          ),
          undefined,
        ])
        return { fileID, reused: false }
      }),
    )

  /**
   * Ends once the connector is known to be offered: remembered from an earlier look, which survives a restart so the
   * tool is there for the first request, or found now, asking again while the answer is no.
   */
  const ready = Effect.gen(function* () {
    if ((yield* ctx.storage.get(connectorKey)) === ctx.url) return
    while (!(yield* available(ctx.url))) yield* Effect.sleep(defaults.retry)
    yield* ctx.storage.update(connectorKey, () => [ctx.url, undefined])
  })

  /** A call found the tool gone: the next Location to start looks again instead of trusting the record. */
  const lost = ctx.storage.update(connectorKey, () => [undefined, undefined])

  const forget = (fileID: string) =>
    ctx.storage.update(uploadsKey, (current) => {
      const kept = decodeUploads(current).filter((item) => item.fileID !== fileID)
      return [kept.length > 0 ? encodeUploads(kept) : undefined, undefined]
    })

  return {
    gate,
    route,
    ready,
    execute,
    forgetModels: Effect.sync(() => inputs.clear()),
    tool: {
      name: toolName,
      description,
      input: standard(Input),
      // Direct even with Code Mode: a script would get the frames without their times, and the model nothing to look at.
      options: { codemode: false },
      execute: (input: Input, context: Tool.Context) => execute(input, context),
    },
  }
}

type Inspected = { readonly path: string; readonly size: number; readonly modified: number }

const same = (item: Uploaded, session: string, file: Inspected) =>
  item.session === session && item.path === file.path && item.size === file.size && item.modified === file.modified

/** Refuses, before anything leaves the machine, what the connector could not take: no file, too big, not a video. */
const inspect = Effect.fnUntraced(function* (file: string) {
  const stat = yield* Effect.tryPromise(() => fs.stat(file)).pipe(
    Effect.mapError(() => new Tool.Error({ message: `No video file at ${file}.` })),
  )
  if (!stat.isFile()) return yield* new Tool.Error({ message: `${file} is not a file.` })
  if (stat.size > limits.uploadBytes)
    return yield* new Tool.Error({
      message: `${file} has ${Math.ceil(stat.size / 1024 / 1024)} MB; videos of up to ${limits.uploadBytes / 1024 / 1024} MB can be viewed. Offer to work on a shorter or more compressed copy.`,
    })
  const head = yield* Effect.tryPromise(() => Bun.file(file).slice(0, 12).bytes()).pipe(
    Effect.mapError(() => new Tool.Error({ message: `${file} could not be read.` })),
  )
  // MP4 and MOV start with a box whose type is "ftyp"; WebM starts with the EBML magic number.
  const container =
    String.fromCharCode(...head.subarray(4, 8)) === "ftyp" ||
    [0x1a, 0x45, 0xdf, 0xa3].every((byte, index) => head[index] === byte)
  if (!container)
    return yield* new Tool.Error({ message: `${file} is not an MP4, MOV or WebM video, so it cannot be viewed.` })
  return { path: file, size: stat.size, modified: stat.mtimeMs } satisfies Inspected
})

const failure = (error: ConnectorError) =>
  new Tool.Error({
    message:
      error.kind === "missing"
        ? "The video connector is not available to the account serving this conversation, so the video cannot be viewed. Tell the user; do not guess what the video contains."
        : error.kind === "rejected"
          ? `The video connector refused the request: ${error.message}${error.parameters ? " Its contract may have changed; tell the user if adjusting the arguments does not help." : ""}`
          : `${error.message} The video was not viewed; tell the user, and do not guess what it contains.`,
  })

function standard<A>(schema: Schema.Codec<A, unknown>) {
  return {
    "~standard": {
      ...Schema.toStandardSchemaV1(schema)["~standard"],
      ...Schema.toStandardJSONSchemaV1(schema)["~standard"],
    },
  }
}

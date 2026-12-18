import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { advance } from "../../core/test/lib/clock"
import { it } from "../../core/test/lib/effect"
import { available, deafNote, defaults, makeVideo, toolName } from "../src/video"
import { limits } from "../src/video/connector"
import { storage } from "./fixture/storage"
import { frame, videoProxy, videoTool } from "./fixture/video-proxy"

const model = (id: string, input: string[]) => ({
  ...Model.Ref.parse(`llm-proxy/${id}`),
  capabilities: { tools: true, input, output: ["text"] },
})
const hearing = model("hearing", ["text", "image", "audio"])
const seeing = model("seeing", ["text", "image"])
const reading = model("reading", ["text"])

/** An MP4 as far as its first bytes go, which is all that is checked before the connector sees the file. */
const mp4 = (payload: string) =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom"), Buffer.from(payload)])

const setup = (options: { readonly deny?: boolean } = {}) =>
  Effect.gen(function* () {
    const proxy = yield* videoProxy
    const tmp = yield* tmpdirScoped("opencode-video-")
    const clip = path.join(tmp.path, "clip.mp4")
    yield* Effect.promise(() => fs.writeFile(clip, mp4("a ten second clip")))
    const asked: { action: string; resources: readonly string[] }[] = []
    const kept = storage()
    /** The plugin as a server start builds it: with what the last run stored, or with nothing. */
    const restarted = (remembering: boolean) =>
      makeVideo({
        url: proxy.url,
        directory: tmp.path,
        storage: remembering ? kept : storage(),
        permission: {
          assert: (input) =>
            options.deny
              ? Effect.fail(new Tool.Error({ message: "The user's rules deny this" }))
              : Effect.sync(() => void asked.push({ action: input.action, resources: input.resources })),
        },
        model: { list: () => Effect.succeed({ data: [hearing, seeing, reading] }) },
      })
    const video = restarted(true)
    const scope = (sessionID: string, by: Model.Ref) => ({
      sessionID: Session.ID.make(sessionID),
      agent: Agent.ID.make("build"),
      model: by,
    })
    /** The tools a request of this model keeps, after the plugin's hook saw it. */
    const offers = (sessionID: string, by: Model.Ref) => {
      const tools = { [toolName]: { description: "", input: {} }, read: { description: "", input: {} } }
      return video
        .gate({ ...scope(sessionID, by), system: [], messages: [], options: {}, tools })
        .pipe(Effect.as(tools), Effect.map(Object.keys))
    }
    /** What the conversation's own model request shows the plugin before any tool call of that conversation. */
    const speaks = (sessionID: string, by: Model.Ref, headers: Record<string, string> = {}) =>
      offers(sessionID, by).pipe(
        Effect.andThen(
          video.route({ ...scope(sessionID, by), kind: "primary", headers: { "User-Agent": "opencode", ...headers } }),
        ),
      )
    const view = (sessionID: string, input: Parameters<typeof video.execute>[0]) =>
      video.execute(input, {
        sessionID: Session.ID.make(sessionID),
        agent: Agent.ID.make("build"),
        messageID: SessionMessage.ID.make("msg_video"),
        id: Tool.CallID.make("call_video"),
      })
    const sources = () => proxy.views().map((args) => args.source_ref)
    return { proxy, tmp, clip, asked, video, restarted, offers, speaks, view, sources }
  })

const kinds = (result: { content: ReadonlyArray<Tool.Content> }) =>
  result.content.map((item) => (item.type === "text" ? "text" : item.mime))

it.effect("the first window uploads the file, later windows and pages reuse it, and blocks keep their order", () =>
  Effect.gen(function* () {
    const { proxy, clip, asked, speaks, view } = yield* setup()
    yield* speaks("ses_child", hearing, { "x-session-affinity": "ses_parent", "X-Session-Id": "ses_parent" })

    const first = yield* view("ses_child", { path: "clip.mp4", fps: 1, resolution: 48 })
    expect(asked).toEqual([{ action: toolName, resources: [clip] }])
    // The bytes that arrived at the signed URL are the file's, and that request carries no session header.
    expect(Buffer.from([...proxy.files.values()][0].bytes ?? []).toString()).toContain("a ten second clip")
    const put = proxy.requests.find((item) => item.method === "PUT")
    expect(put?.headers["x-ms-blob-type"]).toBe("BlockBlob")
    expect(put?.headers["x-session-affinity"]).toBeUndefined()
    // Uploads and connector requests carry the session headers of the conversation's own request, and only those.
    const routed = proxy.requests.filter((item) => item.method === "POST")
    expect(routed.map((item) => item.rpc ?? item.path)).toEqual([
      "/backend-api/files",
      "/backend-api/files/file_00000001/uploaded",
      "initialize",
      "notifications/initialized",
      "tools/call",
    ])
    for (const item of routed) {
      expect(item.headers).toMatchObject({ "x-session-affinity": "ses_parent", "x-session-id": "ses_parent" })
      expect(item.headers["user-agent"]).not.toBe("opencode")
    }

    // One page: its metadata, then each frame after its time, then the audio after its range. The connector sent the
    // audio as two pieces that follow each other; the page hands them on as one.
    expect(kinds(first).slice(0, 5)).toEqual(["text", "text", "image/png", "text", "image/png"])
    expect(kinds(first).slice(-2)).toEqual(["text", "audio/wav"])
    expect(kinds(first).filter((kind) => kind === "audio/wav")).toHaveLength(1)
    expect(first.content[1]).toEqual({ type: "text", text: "Frame at 0.000000000 seconds." })
    expect(first.content[2]).toEqual({ type: "file", uri: `data:image/png;base64,${frame}`, mime: "image/png" })
    expect(first.content.at(-2)).toEqual({ type: "text", text: "Audio [0.000s, 11.000s]" })
    const page = first.content[0]
    const cursor: unknown = page.type === "text" ? JSON.parse(page.text).next_cursor : undefined
    if (typeof cursor !== "string") throw new Error("the first page of a 30 second video names the next one")

    // The next page and another window: the same upload, and the arguments as given.
    const second = yield* view("ses_child", { path: "clip.mp4", fps: 1, resolution: 48, cursor })
    expect(second.content[1]).toEqual({ type: "text", text: "Frame at 12.000000000 seconds." })
    yield* view("ses_child", { path: clip, start: 2.5, end: 3.5, fps: 10, modalities: ["frames"] })
    expect(proxy.uploads()).toBe(1)
    const source = "sediment://file_00000001"
    expect(proxy.views()).toEqual([
      { source_ref: source, fps: 1, resolution: 48, modalities: ["frames", "audio"] },
      { source_ref: source, fps: 1, resolution: 48, cursor, modalities: ["frames", "audio"] },
      { source_ref: source, start: 2.5, end: 3.5, fps: 10, modalities: ["frames"] },
    ])
    expect(new Set(proxy.called())).toEqual(new Set([videoTool]))
  }),
)

it.effect("an upload still being processed is waited for, and one that never gets ready fails", () =>
  Effect.gen(function* () {
    const { proxy, view, sources } = yield* setup()
    proxy.state.retries = 2
    const ready = yield* view("ses_slow", { path: "clip.mp4", modalities: [] }).pipe(
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => ready.pollUnsafe() !== undefined)
    expect((yield* Fiber.join(ready)).content).toHaveLength(1)
    expect(proxy.requests.filter((item) => item.path.endsWith("/uploaded"))).toHaveLength(3)

    proxy.state.retries = Number.POSITIVE_INFINITY
    const stuck = yield* view("ses_stuck", { path: "clip.mp4", modalities: [] }).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    )
    yield* advance(() => stuck.pollUnsafe() !== undefined)
    expect((yield* Fiber.join(stuck)).message).toContain("did not make the upload ready in time")
    expect(sources()).toHaveLength(1)
  }),
)

it.effect("a changed file, another conversation and an upload past its seven days each get a new upload", () =>
  Effect.gen(function* () {
    const { proxy, clip, view, sources } = yield* setup()
    const watch = (sessionID: string) => view(sessionID, { path: clip, modalities: [] })
    yield* watch("ses_a")
    yield* watch("ses_a")
    yield* Effect.promise(() => fs.writeFile(clip, mp4("the same clip, edited and longer")))
    yield* watch("ses_a")
    // The apps server answering in plain JSON instead of an event stream reads the same.
    proxy.state.stream = false
    yield* watch("ses_b")
    yield* TestClock.adjust(limits.uploadLifetime)
    yield* watch("ses_b")
    expect(sources()).toEqual([1, 1, 2, 3, 4].map((id) => `sediment://file_0000000${id}`))
    expect(Buffer.from(proxy.files.get("file_00000002")?.bytes ?? []).toString()).toContain("edited and longer")
  }),
)

it.effect("a file the connector can no longer read is sent again once; a fresh one it refuses is not", () =>
  Effect.gen(function* () {
    const { proxy, view, sources } = yield* setup()
    const watch = (sessionID: string) => view(sessionID, { path: "clip.mp4", modalities: ["frames"], end: 2 })
    yield* watch("ses_a")
    // As an upload that expired early, or a conversation the proxy moved to another account.
    proxy.state.unreadable.add("file_00000001")
    expect(kinds(yield* watch("ses_a"))).toEqual(["text", "text", "image/png", "text", "image/png"])
    yield* watch("ses_a")
    expect(sources()).toEqual([1, 1, 2, 2].map((id) => `sediment://file_0000000${id}`))

    // A file the connector cannot decode is refused on its first upload: no second attempt, and nothing is kept.
    proxy.state.undecodable = true
    const refused = yield* watch("ses_b").pipe(Effect.flip)
    expect(refused).toBeInstanceOf(Tool.Error)
    expect(refused.message).toContain("The video could not be read or decoded")
    expect(proxy.uploads()).toBe(3)
    yield* watch("ses_b").pipe(Effect.flip)
    expect(proxy.uploads()).toBe(4)
    expect(new Set(proxy.called())).toEqual(new Set([videoTool]))
  }),
)

it.effect("arguments the connector refuses reach the model in its words, and the upload is kept", () =>
  Effect.gen(function* () {
    const { proxy, view } = yield* setup()
    yield* view("ses_a", { path: "clip.mp4", modalities: [] })
    const refused = yield* view("ses_a", { path: "clip.mp4", modalities: [], cursor: "another-window.12" }).pipe(
      Effect.flip,
    )
    expect(refused.message).toContain("Parameters failed connector schema validation: cursor does not match the window")
    expect(refused.message).toContain("Its contract may have changed")
    yield* view("ses_a", { path: "clip.mp4", modalities: [] })
    expect(proxy.uploads()).toBe(1)
  }),
)

it.effect("a model that cannot hear gets frames only, and is told the audio was left out when it mattered", () =>
  Effect.gen(function* () {
    const { proxy, speaks, view } = yield* setup()
    yield* speaks("ses_seeing", seeing)
    const cases = [
      // What was asked, what the connector receives, and whether the result says the audio is missing.
      { session: "ses_seeing", asked: undefined, sent: ["frames"], told: true },
      { session: "ses_seeing", asked: ["frames", "audio"] as const, sent: ["frames"], told: true },
      { session: "ses_seeing", asked: ["audio"] as const, sent: [], told: true },
      { session: "ses_seeing", asked: ["frames"] as const, sent: ["frames"], told: false },
      // A conversation whose requests the plugin never saw: nothing says its model can hear.
      { session: "ses_unseen", asked: undefined, sent: ["frames"], told: true },
    ]
    for (const item of cases) {
      const result = yield* view(item.session, {
        path: "clip.mp4",
        end: 1,
        ...(item.asked ? { modalities: item.asked } : {}),
      })
      expect(proxy.views().at(-1)?.modalities).toEqual(item.sent)
      expect(kinds(result)).not.toContain("audio/wav")
      expect(result.content.at(-1)).toEqual(
        item.told ? { type: "text", text: deafNote } : expect.objectContaining({ type: "file" }),
      )
    }
    // Without the conversation's headers, the proxy still gets one session to keep the upload and the calls together.
    expect(proxy.requests.findLast((item) => item.rpc === "tools/call")?.headers).toMatchObject({
      "x-session-affinity": "ses_unseen",
      "x-opencode-session-id": "ses_unseen",
    })
  }),
)

it.effect("the tool is kept out of the requests of a model that cannot see images", () =>
  Effect.gen(function* () {
    const { offers } = yield* setup()
    expect(yield* offers("ses_a", reading)).toEqual(["read"])
    expect(yield* offers("ses_b", seeing)).toEqual([toolName, "read"])
    // A model the catalog does not list yet is not assumed blind.
    expect(yield* offers("ses_c", Model.Ref.parse("llm-proxy/not-loaded"))).toEqual([toolName, "read"])
  }),
)

it.effect("what cannot be viewed is refused before anything is asked or sent", () =>
  Effect.gen(function* () {
    const { proxy, tmp, asked, view } = yield* setup()
    const note = path.join(tmp.path, "notes.txt")
    const huge = path.join(tmp.path, "huge.mp4")
    yield* Effect.promise(async () => {
      await fs.writeFile(note, "this is not a video, whatever its name says")
      await fs.writeFile(huge, mp4(""))
      // Sparse: the size is all that counts, and no byte beyond the header is written.
      await fs.truncate(huge, limits.uploadBytes + 1)
    })
    expect(limits.uploadBytes).toBe(512 * 1024 * 1024)
    const cases = [
      { path: "missing.mp4", message: `No video file at ${path.join(tmp.path, "missing.mp4")}.` },
      { path: tmp.path, message: `${tmp.path} is not a file.` },
      { path: note, message: `${note} is not an MP4, MOV or WebM video, so it cannot be viewed.` },
      { path: huge, message: `${huge} has 513 MB; videos of up to 512 MB can be viewed.` },
    ]
    for (const item of cases) {
      const refused = yield* view("ses_a", { path: item.path }).pipe(Effect.flip)
      expect(refused).toBeInstanceOf(Tool.Error)
      expect(refused.message).toStartWith(item.message)
    }
    expect(asked).toEqual([])
    expect(proxy.requests).toEqual([])
  }),
)

it.effect("a refused permission sends nothing", () =>
  Effect.gen(function* () {
    const { proxy, view } = yield* setup({ deny: true })
    expect((yield* view("ses_a", { path: "clip.mp4" }).pipe(Effect.flip)).message).toBe("The user's rules deny this")
    expect(proxy.requests).toEqual([])
  }),
)

it.effect("a missing connector and a failing proxy are told apart, and nothing else is ever called", () =>
  Effect.gen(function* () {
    const { proxy, view } = yield* setup()
    const failing = (session: string) => view(session, { path: "clip.mp4" }).pipe(Effect.flip)

    proxy.state.status.set("/backend-api/files", 500)
    expect((yield* failing("ses_a")).message).toStartWith("The file storage refused the upload (HTTP 500).")
    proxy.state.status.clear()

    proxy.state.status.set("/backend-api/ps/mcp", 502)
    expect((yield* failing("ses_b")).message).toStartWith("The video connector answered HTTP 502.")
    proxy.state.status.clear()

    // The proxy's own refusal, as for a billing mode that these routes do not serve, is passed on in its words.
    proxy.state.status.set("/backend-api/files", 400)
    proxy.state.reason = { code: "billing_mode_not_supported", message: "Modalidade api nao se aplica a esta rota." }
    expect((yield* failing("ses_billing")).message).toStartWith(
      "The file storage refused the upload (HTTP 400: billing_mode_not_supported, Modalidade api nao se aplica a esta rota.).",
    )
    proxy.state.status.clear()

    proxy.state.garbled = true
    expect((yield* failing("ses_c")).message).toStartWith("The video connector sent an answer this server cannot read.")
    proxy.state.garbled = false

    // The account lost the connector: the apps server still answers, with every other tool it has.
    proxy.state.tools = proxy.state.tools.filter((name) => name !== videoTool)
    expect((yield* failing("ses_d")).message).toStartWith(
      "The video connector is not available to the account serving this conversation",
    )
    expect(new Set(proxy.called())).toEqual(new Set([videoTool]))
  }),
)

it.effect("Locations starting together share one look for the connector, and a no is asked again only later", () =>
  Effect.gen(function* () {
    const { proxy } = yield* setup()
    const asks = () => proxy.requests.filter((item) => item.rpc === "initialize").length
    proxy.state.tools = proxy.state.tools.filter((name) => name !== videoTool)

    // The look reads every page of the tool list before it answers no.
    expect(yield* Effect.all([available(proxy.url), available(proxy.url)], { concurrency: 2 })).toEqual([false, false])
    expect(proxy.requests.filter((item) => item.rpc === "tools/list")).toHaveLength(2)
    expect(asks()).toBe(1)
    proxy.state.tools.push(videoTool)
    expect(yield* available(proxy.url)).toBe(false)
    expect(asks()).toBe(1)
    yield* TestClock.adjust(defaults.retry)
    expect(yield* available(proxy.url)).toBe(true)
    expect(asks()).toBe(2)

    // A proxy that does not answer counts as a no, and looking never calls a tool.
    expect(yield* available("http://127.0.0.1:1")).toBe(false)
    expect(proxy.called()).toEqual([])
  }),
)

it.effect("a found connector is remembered across restarts, until a call finds it gone", () =>
  Effect.gen(function* () {
    const { proxy, video, restarted, view } = yield* setup()
    const asks = () => proxy.requests.filter((item) => item.rpc === "tools/list").length
    yield* video.ready
    expect(asks()).toBe(1)
    // The next start of the server has the tool at once; one that never knew the proxy has to look.
    yield* restarted(true).ready
    expect(asks()).toBe(1)
    yield* restarted(false).ready
    expect(asks()).toBe(2)

    // The account lost the connector: after the call that found out, a start waits for it to come back.
    proxy.state.tools = proxy.state.tools.filter((name) => name !== videoTool)
    yield* view("ses_a", { path: "clip.mp4" }).pipe(Effect.flip)
    const waiting = yield* restarted(true).ready.pipe(Effect.forkChild({ startImmediately: true }))
    yield* advance(() => asks() === 4)
    expect(waiting.pollUnsafe()).toBeUndefined()
    proxy.state.tools.push(videoTool)
    yield* advance(() => waiting.pollUnsafe() !== undefined)
    expect(asks()).toBe(6)
  }),
)

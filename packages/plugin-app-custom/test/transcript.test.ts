import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { Session } from "@opencode/schema/session"
import { list, skills } from "../src/transcript"
import { Transcript } from "../src/transcript/rpc"

const sessionID = Session.ID.make("ses_transcript")
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const decode = Schema.decodeUnknownSync(SessionMessage.Info)

const user = decode({
  id: "msg_user",
  type: "user",
  time: { created: 1 },
  text: "Compare these",
  files: [{ data: image, mime: "image/png", name: "pasted.png", source: { type: "inline" } }],
})

const assistant = decode({
  id: "msg_assistant",
  type: "assistant",
  time: { created: 2 },
  agent: "build",
  model: { providerID: "test", id: "test" },
  content: [
    { type: "text", text: "Reading" },
    {
      type: "tool",
      id: "tool_read",
      name: "read",
      time: { created: 2 },
      state: {
        status: "completed",
        input: { path: "/repo/chart.png" },
        content: [
          { type: "text", text: "Image read successfully" },
          { type: "file", uri: `data:image/png;base64,${image}`, mime: "image/png", name: "/repo/chart.png" },
          { type: "file", uri: "file:///repo/notes.md", mime: "text/markdown" },
        ],
        metadata: { truncated: false },
      },
    },
    {
      type: "tool",
      id: "tool_screenshot",
      name: "screenshot",
      time: { created: 3 },
      state: {
        status: "error",
        input: {},
        error: { type: "unknown", message: "Timed out" },
        content: [{ type: "file", uri: `data:image/jpeg;base64,${image}`, mime: "image/jpeg" }],
      },
    },
  ],
})

test("lists the requested page with inline tool-result media emptied and everything else intact", async () => {
  const requests: unknown[] = []
  const page = await Effect.runPromise(
    list(
      {
        list: (input) =>
          Effect.sync(() => {
            requests.push(input)
            return { data: [user, assistant], cursor: { previous: "cursor-previous", next: undefined } }
          }),
      },
      { sessionID, cursor: "cursor-current", limit: 20 },
    ),
  )

  expect(requests).toEqual([{ sessionID, cursor: "cursor-current", limit: 20 }])
  expect(page.cursor).toEqual({ previous: "cursor-previous" })
  expect(page.data[0]).toEqual(Schema.encodeSync(SessionMessage.Info)(user))
  const [text, read, screenshot] = page.data[1]?.type === "assistant" ? page.data[1].content : []
  expect(text).toEqual({ type: "text", text: "Reading" })
  expect(read?.type === "tool" && read.state.status === "completed" ? read.state.content : undefined).toEqual([
    { type: "text", text: "Image read successfully" },
    { type: "file", uri: "data:image/png;base64,", mime: "image/png", name: "/repo/chart.png" },
    { type: "file", uri: "file:///repo/notes.md", mime: "text/markdown" },
  ])
  expect(
    screenshot?.type === "tool" && screenshot.state.status === "error" ? screenshot.state.content : undefined,
  ).toEqual([{ type: "file", uri: "data:image/jpeg;base64,", mime: "image/jpeg" }])
  expect(await Transcript.Definition.methods.list.output["~standard"].validate(page)).toEqual({ value: page })
})

test("lists skills loaded into the session in first-load order, across every page", async () => {
  const skillMessage = (id: string, created: number, skill: string, name: string) =>
    decode({ id, type: "skill", time: { created }, skill, name, text: "instructions" })
  const tool = (id: string, created: number, status: "completed" | "error", skill: string) =>
    status === "completed"
      ? {
          type: "tool",
          id,
          name: "skill",
          time: { created },
          state: {
            status,
            input: { id: skill },
            content: [{ type: "text", text: "loaded" }],
            metadata: { name: `${skill} name` },
          },
        }
      : {
          type: "tool",
          id,
          name: "skill",
          time: { created },
          state: { status, input: { id: skill }, error: { type: "unknown", message: "denied" } },
        }
  const pages: Record<string, SessionMessage.Info[][]> = {
    skill: [
      Array.from({ length: 200 }, (_, index) => skillMessage(`msg_s${index}`, 10 + index, "review", "Review")),
      [skillMessage("msg_late", 900, "late", "Late")],
    ],
    user: [
      [
        user,
        decode({
          id: "msg_user_skill",
          type: "user",
          time: { created: 5 },
          text: "$effect",
          skills: [{ id: "effect", name: "Effect", text: "body" }],
        }),
      ],
    ],
    assistant: [
      [
        assistant,
        decode({
          id: "msg_tools",
          type: "assistant",
          time: { created: 3 },
          agent: "build",
          model: { providerID: "test", id: "test" },
          content: [
            tool("tool_ok", 4, "completed", "docx"),
            tool("tool_denied", 2, "error", "pdf"),
            tool("tool_dup", 950, "completed", "effect"),
          ],
        }),
      ],
    ],
  }
  const requests: Array<{ type?: string; cursor?: string; order?: string }> = []
  const loaded = await Effect.runPromise(
    skills(
      {
        list: (input) =>
          Effect.sync(() => {
            requests.push({ type: input.type, cursor: input.cursor, order: input.order })
            const index = input.cursor ? Number(input.cursor.split(":")[1]) : 0
            return { data: pages[input.type ?? ""]?.[index] ?? [], cursor: { next: `${input.type}:${index + 1}` } }
          }),
      },
      sessionID,
    ),
  )

  expect(loaded).toEqual({
    data: [
      { id: "docx", name: "docx name" },
      { id: "effect", name: "Effect" },
      { id: "review", name: "Review" },
      { id: "late", name: "Late" },
    ],
  })
  expect(requests.filter((request) => request.type === "skill")).toEqual([
    { type: "skill", cursor: undefined, order: "asc" },
    { type: "skill", cursor: "skill:1", order: undefined },
  ])
  expect(requests.filter((request) => request.type !== "skill")).toHaveLength(2)
  expect(await Transcript.Definition.methods.skills.output["~standard"].validate(loaded)).toEqual({ value: loaded })
})

test("omits visual_render input.html in transcript list without mutating history and preserves metadata.visual", async () => {
  const inlineHtml = "<!doctype html><html><body><div>Revenue chart</div></body></html>"
  const visualAssistant = decode({
    id: "msg_visual",
    type: "assistant",
    time: { created: 10 },
    agent: "build",
    model: { providerID: "test", id: "test" },
    content: [
      {
        type: "tool",
        id: "tool_vis_done",
        name: "visual_render",
        time: { created: 10 },
        state: {
          status: "completed",
          input: { title: "Revenue Q4", html: inlineHtml, height: 320 },
          content: [{ type: "text", text: "Visual shown inline above your reply." }],
          metadata: { visual: { id: "vis_abc123", title: "Revenue Q4", height: 320 } },
        },
      },
      {
        type: "tool",
        id: "tool_vis_running",
        name: "visual_render",
        time: { created: 11 },
        state: {
          status: "running",
          input: { title: "Live KPI", html: inlineHtml, height: 240 },
          metadata: {},
        },
      },
      {
        type: "tool",
        id: "tool_vis_path",
        name: "visual_render",
        time: { created: 12 },
        state: {
          status: "completed",
          input: { title: "From File", path: "/tmp/report.html", height: 480 },
          content: [{ type: "text", text: "Visual shown inline above your reply." }],
          metadata: { visual: { id: "vis_file99", title: "From File", height: 480 } },
        },
      },
      {
        type: "tool",
        id: "tool_vis_streaming",
        name: "visual_render",
        time: { created: 13 },
        state: {
          status: "streaming",
          input: `{"title":"Big","html":"${inlineHtml}`,
        },
      },
      {
        type: "tool",
        id: "tool_other_streaming",
        name: "read",
        time: { created: 14 },
        state: {
          status: "streaming",
          input: '{"path":"/repo/a.ts"}',
        },
      },
    ],
  })

  const page = await Effect.runPromise(
    list(
      {
        list: () => Effect.succeed({ data: [visualAssistant], cursor: {} }),
      },
      { sessionID },
    ),
  )

  const parts = page.data[0]?.type === "assistant" ? page.data[0].content : []
  const [done, running, fromPath, streamingVisual, streamingOther] = parts

  expect(done?.type === "tool" && done.state.status === "completed" ? done.state.input : undefined).toEqual({
    title: "Revenue Q4",
    height: 320,
  })
  expect(done?.type === "tool" && done.state.status === "completed" ? done.state.metadata : undefined).toEqual({
    visual: { id: "vis_abc123", title: "Revenue Q4", height: 320 },
  })
  expect(running?.type === "tool" && running.state.status === "running" ? running.state.input : undefined).toEqual({
    title: "Live KPI",
    height: 240,
  })
  expect(fromPath?.type === "tool" && fromPath.state.status === "completed" ? fromPath.state.input : undefined).toEqual({
    title: "From File",
    path: "/tmp/report.html",
    height: 480,
  })
  expect(streamingVisual?.type === "tool" && streamingVisual.state.status === "streaming" ? streamingVisual.state.input : undefined).toBe("")
  expect(streamingOther?.type === "tool" && streamingOther.state.status === "streaming" ? streamingOther.state.input : undefined).toBe(
    '{"path":"/repo/a.ts"}',
  )
  // Original message history must stay intact for the model.
  const originalDone = visualAssistant.type === "assistant" ? visualAssistant.content[0] : undefined
  expect(originalDone?.type === "tool" && originalDone.state.status === "completed" ? originalDone.state.input.html : undefined).toBe(
    inlineHtml,
  )
  const originalStreaming = visualAssistant.type === "assistant" ? visualAssistant.content[3] : undefined
  expect(
    originalStreaming?.type === "tool" && originalStreaming.state.status === "streaming"
      ? originalStreaming.state.input
      : undefined,
  ).toBe(`{"title":"Big","html":"${inlineHtml}`)
  expect(await Transcript.Definition.methods.list.output["~standard"].validate(page)).toEqual({ value: page })
})

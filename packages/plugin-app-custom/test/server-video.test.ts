import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect } from "bun:test"
import { OpenCode } from "@opencode/client"
import { ServerProcess } from "@opencode/server/process"
import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { deafNote, toolName } from "../src/video"
import { frame, sound, videoProxy, videoTool, type VideoProxy } from "./fixture/video-proxy"

const models = { hearing: ["text", "image", "audio"], seeing: ["text", "image"], reading: ["text"] }

/** One Responses answer: a call of a function, or a final message. */
const answer = (item: Record<string, unknown>) => [
  { type: "response.created", response: { id: "resp_fixture" } },
  { type: "response.output_item.added", output_index: 0, item },
  { type: "response.output_item.done", output_index: 0, item },
  {
    type: "response.completed",
    response: { id: "resp_fixture", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  },
]
const says = (text: string) =>
  answer({
    type: "message",
    id: "msg_fixture",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  })
const calls = (name: string, input: Record<string, unknown>) =>
  answer({
    type: "function_call",
    id: "fc_fixture",
    call_id: "call_fixture",
    name,
    arguments: JSON.stringify(input),
    status: "completed",
  })

/** A server with the plugin, whose only provider is the fake proxy, as the real one is the conversation's provider. */
const start = (proxy: VideoProxy) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-plugin-video-")
    const config = path.join(tmp.path, "config")
    const directory = path.join(tmp.path, "location")
    const pluginPackage = path.join(tmp.path, "plugin")
    const clip = path.join(directory, "clip.mp4")
    const plugin = pathToFileURL(path.resolve(import.meta.dir, "../src/index.ts")).href
    yield* Effect.promise(async () => {
      await Promise.all([config, directory, pluginPackage].map((item) => fs.mkdir(item, { recursive: true })))
      await fs.writeFile(
        path.join(pluginPackage, "package.json"),
        JSON.stringify({ type: "module", exports: "./index.ts" }),
      )
      await fs.writeFile(path.join(pluginPackage, "index.ts"), `export { default } from ${JSON.stringify(plugin)}\n`)
      await fs.writeFile(path.join(directory, "opencode.json"), "{}")
      await fs.writeFile(clip, Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypisom a clip")]))
    })
    // The plugin reads the proxy's address from the environment.
    const previous = process.env.OPENCODE_LLM_PROXY_URL
    process.env.OPENCODE_LLM_PROXY_URL = proxy.url
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.OPENCODE_LLM_PROXY_URL
        if (previous !== undefined) process.env.OPENCODE_LLM_PROXY_URL = previous
      }),
    )
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test" },
      // In memory: a database file would import the legacy credentials of whoever runs the test.
      database: { path: ":memory:" },
      config: {
        directory: config,
        content: JSON.stringify({
          plugins: [pluginPackage],
          providers: {
            "llm-proxy": {
              name: "Fixture",
              env: [],
              package: "@opencode/ai/providers/openai/responses",
              settings: { baseURL: `${proxy.url}/backend-api/codex`, apiKey: "fixture", store: false },
              models: Object.fromEntries(
                Object.entries(models).map(([id, input]) => [
                  id,
                  {
                    modelID: id,
                    name: id,
                    capabilities: { tools: true, input, output: ["text"] },
                    limit: { context: 200_000, output: 32_000 },
                  },
                ]),
              ),
            },
          },
        }),
      },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const client = OpenCode.make({
      baseUrl: HttpServer.formatAddress(server.address),
      headers: { authorization: `Basic ${btoa("opencode:secret")}` },
    })
    /**
     * One prompt in a new session of that model, run to the end; returns the session and what the model was sent,
     * request by request. With `child`, the session is a subagent's: a child of another new session.
     */
    const ask = (model: keyof typeof models, text: string, child = false) =>
      Effect.promise(async () => {
        const from = proxy.conversations.length
        const input = { location: { directory }, model: { providerID: "llm-proxy", id: model } }
        const parent = child ? await client.session.create(input) : undefined
        const session = await client.session.create({ ...input, ...(parent ? { parentID: parent.id } : {}) })
        await client.session.prompt({ sessionID: session.id, text })
        await client.experimental.session.wait({ sessionID: session.id })
        return {
          session: session.id,
          parent: parent?.id,
          // Its own steps only: titles carry no tools, and a finished child also wakes its parent.
          requests: proxy.conversations
            .slice(from)
            .filter((item) => item.body.tools !== undefined && item.headers["x-opencode-session-id"] === session.id),
        }
      })
    return { clip, ask }
  })

const offered = (request: { body: Record<string, any> }): string[] =>
  (request.body.tools ?? []).map((tool: { name: string }) => tool.name)

it.live(
  "a session's model watches a local video: frames and audio come back as the function's output, per model",
  () =>
    Effect.gen(function* () {
      const proxy = yield* videoProxy
      const { clip, ask } = yield* start(proxy)
      // Asked about the clip, the model asks for the video once, then answers from what the function returned.
      proxy.state.model = (body) =>
        offered({ body }).includes(toolName) &&
        JSON.stringify(body.input).includes("clip.mp4") &&
        !body.input.some((item: any) => item.type === "function_call_output")
          ? calls(toolName, { path: clip, end: 2 })
          : says("done")

      // The plugin offers the tool once it found the connector, which it looks for without holding the server back.
      const deadline = Date.now() + 20_000
      while (!(yield* ask("hearing", "ping")).requests.some((request) => offered(request).includes(toolName)))
        if (Date.now() > deadline) throw new Error("the video tool was never offered")
      const before = proxy.requests.length

      const subagent = yield* ask("hearing", `Attached file: \`${clip}\`\n\nWhat happens in it?`, true)
      const heard = subagent.requests
      expect(heard).toHaveLength(2)
      // Offered as a function of its own beside Code Mode's, so its result reaches the model as media.
      expect(offered(heard[0])).toEqual(expect.arrayContaining(["execute", toolName]))
      const output = heard[1].body.input.find((item: any) => item.type === "function_call_output").output
      expect(output.map((part: any) => part.type)).toEqual([
        "input_text",
        "input_text",
        "input_image",
        "input_text",
        "input_image",
        "input_text",
        "input_audio",
      ])
      expect(output[1]).toEqual({ type: "input_text", text: "Frame at 0.000000000 seconds." })
      expect(JSON.stringify(output[2])).toContain(frame)
      expect(JSON.stringify(output[6])).toContain(sound)
      // The upload and the connector calls carry the conversation's own session headers: a subagent's requests are
      // known to the proxy by its parent, so its files stay with the account that serves the whole family.
      const family = {
        "x-session-affinity": subagent.parent,
        "x-opencode-session": subagent.parent,
        "x-session-id": subagent.parent,
        "x-opencode-session-id": subagent.session,
      }
      expect(subagent.parent).toStartWith("ses_")
      expect(heard[0].headers).toMatchObject(family)
      const sent = proxy.requests.slice(before).filter((item) => item.method === "POST")
      expect(sent.map((item) => item.rpc ?? item.path)).toContain("/backend-api/files")
      for (const item of sent) expect(item.headers).toMatchObject(family)
      expect(proxy.views().at(-1)).toMatchObject({ modalities: ["frames", "audio"], end: 2 })

      // A model that sees but does not hear: frames only, and the result says the audio is missing.
      const seen = yield* ask("seeing", "What happens in clip.mp4?")
      const silent = seen.requests[1].body.input.find((item: any) => item.type === "function_call_output").output
      expect(silent.map((part: any) => part.type)).toEqual([
        "input_text",
        "input_text",
        "input_image",
        "input_text",
        "input_image",
        "input_text",
      ])
      expect(silent.at(-1)).toEqual({ type: "input_text", text: deafNote })
      expect(proxy.views().at(-1)).toMatchObject({ modalities: ["frames"] })

      // A model that cannot see images is not offered the tool at all.
      const read = (yield* ask("reading", "What happens in clip.mp4?")).requests
      expect(read).toHaveLength(1)
      expect(offered(read[0])).toContain("execute")
      expect(offered(read[0])).not.toContain(toolName)
      expect(new Set(proxy.called())).toEqual(new Set([videoTool]))
    }),
  30_000,
)

it.live(
  "without the connector the tool is not offered",
  () =>
    Effect.gen(function* () {
      const proxy = yield* videoProxy
      proxy.state.tools = proxy.state.tools.filter((name) => name !== videoTool)
      proxy.state.model = () => says("done")
      const { ask } = yield* start(proxy)
      // The first request starts the plugin, which reads the whole tool list before it decides.
      yield* ask("hearing", "ping")
      const deadline = Date.now() + 20_000
      while (proxy.requests.filter((item) => item.rpc === "tools/list").length < 2) {
        if (Date.now() > deadline) throw new Error("the plugin never looked for the connector")
        yield* Effect.sleep("10 millis")
      }
      const asked = (yield* ask("hearing", "What happens in clip.mp4?")).requests
      expect(asked).toHaveLength(1)
      expect(offered(asked[0])).toContain("execute")
      expect(offered(asked[0])).not.toContain(toolName)
      expect(proxy.called()).toEqual([])
    }),
  30_000,
)

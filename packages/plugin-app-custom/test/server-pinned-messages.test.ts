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
import { PinnedMessages } from "../src/pinned-messages/rpc"
import { videoProxy } from "./fixture/video-proxy"

const says = (text: string) => {
  const item = {
    type: "message",
    id: "msg_fixture",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  }
  return [
    { type: "response.created", response: { id: "resp_fixture" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { id: "resp_fixture", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
    },
  ]
}

it.live(
  "a pinned message returns to the model after compaction, and pins follow the session's forks, reverts and end",
  () =>
    Effect.gen(function* () {
      const proxy = yield* videoProxy
      // A summary request ends with the headings to fill in; this summary forgets everything the user said.
      proxy.state.model = (body) =>
        says(JSON.stringify(body.input.at(-1)).includes("## Objective") ? "## Objective\n- Sem detalhes" : "Anotado")
      const tmp = yield* tmpdirScoped("opencode-pinned-messages-")
      const config = path.join(tmp.path, "config")
      const directory = path.join(tmp.path, "location")
      const pluginPackage = path.join(tmp.path, "plugin")
      const plugin = pathToFileURL(path.resolve(import.meta.dir, "../src/index.ts")).href
      yield* Effect.promise(async () => {
        await Promise.all([config, directory, pluginPackage].map((item) => fs.mkdir(item, { recursive: true })))
        await fs.writeFile(
          path.join(pluginPackage, "package.json"),
          JSON.stringify({ type: "module", exports: "./index.ts" }),
        )
        await fs.writeFile(path.join(pluginPackage, "index.ts"), `export { default } from ${JSON.stringify(plugin)}\n`)
      })
      const server = yield* ServerProcess.start<never, never>({
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
        app: { version: "test" },
        database: { path: ":memory:" },
        config: {
          directory: config,
          content: JSON.stringify({
            plugins: [pluginPackage],
            // Nothing of the conversation stays word for word beside the summary.
            compaction: { auto: false, keep: { tokens: 0 } },
            providers: {
              fixture: {
                name: "Fixture",
                env: [],
                package: "@opencode/ai/providers/openai/responses",
                settings: { baseURL: `${proxy.url}/backend-api/codex`, apiKey: "fixture", store: false },
                models: {
                  model: {
                    modelID: "model",
                    name: "model",
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    limit: { context: 200_000, output: 32_000 },
                  },
                },
              },
            },
          }),
        },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const base = HttpServer.formatAddress(server.address)
      const headers = { authorization: `Basic ${btoa("opencode:secret")}` }
      const client = OpenCode.make({ baseUrl: base, headers })
      const rpc = client.rpc(PinnedMessages.Definition)
      const options = { location: { directory } }

      yield* Effect.promise(async () => {
        /** Runs one prompt and returns its message ID and the input the model received for it. */
        const ask = async (sessionID: string, text: string) => {
          const from = proxy.conversations.length
          const admitted = await client.session.prompt({ sessionID, text })
          await client.experimental.session.wait({ sessionID })
          const requests = proxy.conversations
            .slice(from)
            .filter((item) => item.body.tools !== undefined && item.headers["x-opencode-session-id"] === sessionID)
          expect(requests).toHaveLength(1)
          return { id: admitted.id, input: requests[0]!.body.input as ReadonlyArray<Record<string, unknown>> }
        }
        const compact = async (sessionID: string) => {
          const from = proxy.conversations.length
          await client.session.compact({ sessionID })
          await client.experimental.session.wait({ sessionID })
          const latest = await client.message.list({ sessionID, type: "compaction", limit: 1 })
          expect(latest.data[0]).toMatchObject({ status: "completed" })
          return JSON.stringify(proxy.conversations.slice(from).map((item) => item.body.input))
        }
        const restored = (input: ReadonlyArray<Record<string, unknown>>) =>
          input.flatMap((item, index) => (JSON.stringify(item).includes("<pinned-messages>") ? [{ item, index }] : []))
        const pins = async (sessionID: string) =>
          (await rpc.list({ sessionID }, options)).pins.map((pin) => pin.messageID)
        // Cleanup runs off the event stream: wait for it.
        const settles = async (sessionID: string, expected: ReadonlyArray<string>) => {
          const deadline = Date.now() + 10_000
          while (Date.now() < deadline && (await pins(sessionID)).join() !== expected.join()) await Bun.sleep(20)
          expect(await pins(sessionID)).toEqual([...expected])
        }
        const refused = async (sessionID: string, messageID: string) => {
          const url = new URL("/api/rpc/custom.pinned-messages/pin", base)
          url.searchParams.set("location[directory]", directory)
          const response = await fetch(url, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ input: { sessionID, messageID } }),
          })
          expect(response.status).toBeGreaterThanOrEqual(400)
          return JSON.stringify(await response.json())
        }

        const session = await client.session.create({
          title: "Pins",
          location: { directory },
          model: { providerID: "fixture", id: "model" },
        })
        const sessionID = session.id
        const first = await ask(sessionID, "Primeiro canário")
        const second = await ask(sessionID, "Segundo canário")

        const feed = client.event.subscribe()[Symbol.asyncIterator]()
        await feed.next()
        const pinned = await rpc.pin({ sessionID, messageID: first.id, client: "phone" }, options)
        expect(pinned).toMatchObject({
          revision: 1,
          pin: { messageID: first.id, role: "user", preview: "Primeiro canário", textChars: 16 },
        })
        expect(pinned.pin).not.toHaveProperty("text")
        const updated = await (async () => {
          for (let next = await feed.next(); !next.done; next = await feed.next())
            if (next.value.type.startsWith("rpc.custom.pinned-messages.")) return next.value
        })()
        await feed.return?.()
        expect(updated).toMatchObject({
          type: "rpc.custom.pinned-messages.updated",
          data: { sessionID, revision: 1, pins: pinned.pins, client: "phone" },
        })
        expect((await rpc.pin({ sessionID, messageID: first.id }, options)).revision).toBe(1)

        const messages = (await client.message.list({ sessionID, order: "asc", limit: 200 })).data
        const reply = messages.find((message) => message.type === "assistant")!
        const other = messages.find((message) => message.type !== "assistant" && message.type !== "user")!
        expect(await refused("ses_missing", first.id)).toContain("session_not_found")
        expect(await refused(sessionID, "msg_missing")).toContain("message_not_found")
        expect(await refused(sessionID, "not-a-message")).toContain("message_not_found")
        expect(await refused(sessionID, other.id)).toContain("unsupported_message")

        // Still in the conversation: nothing is repeated.
        expect(restored((await ask(sessionID, "Ainda antes")).input)).toEqual([])
        expect(await compact(sessionID)).not.toContain("<pinned-messages>")

        const after = await ask(sessionID, "Depois de compactar")
        expect(restored(after.input)).toHaveLength(1)
        const { item, index } = restored(after.input)[0]!
        expect(item.role).toMatch(/^(system|developer)$/)
        expect(JSON.stringify(item)).toContain("Primeiro canário")
        expect(JSON.stringify(item)).not.toContain("Segundo canário")
        expect(JSON.stringify(after.input[index - 1])).toContain("<conversation-checkpoint>")

        // The next step sends the same prefix, so the prompt cache holds.
        const next = await ask(sessionID, "Mais uma")
        expect(next.input.slice(0, index + 1)).toEqual(after.input.slice(0, index + 1))

        // Pinned only now, already compacted; then a second compaction does not summarize the restored copies.
        await rpc.pin({ sessionID, messageID: second.id }, options)
        await rpc.pin({ sessionID, messageID: reply.id }, options)
        const late = JSON.stringify(restored((await ask(sessionID, "E agora?")).input))
        expect(late).toContain("Segundo canário")
        expect(late).toContain("Anotado")
        expect(await compact(sessionID)).not.toContain("<pinned-messages>")

        await rpc.unpin({ sessionID, messageID: first.id }, options)
        const unpinned = JSON.stringify(restored((await ask(sessionID, "Sem o primeiro")).input))
        expect(unpinned).not.toContain("Primeiro canário")
        expect(unpinned).toContain("Segundo canário")

        // A fork gets the pins of the messages it copied, under its own IDs, before its first prompt.
        const kept = await ask(sessionID, "Fixada e depois revertida")
        await rpc.pin({ sessionID, messageID: kept.id }, options)
        const fork = await client.session.fork({ sessionID, before: kept.id })
        const copied = (await rpc.list({ sessionID: fork.id }, options)).pins
        expect(copied.map((pin) => pin.preview)).toEqual(["Anotado", "Segundo canário"])
        const forkIDs = new Set<string>(
          (await client.message.list({ sessionID: fork.id, limit: 200 })).data.map((message) => message.id),
        )
        expect(copied.every((pin) => forkIDs.has(pin.messageID))).toBe(true)
        expect(JSON.stringify(restored((await ask(fork.id, "Na cópia")).input))).toContain("Segundo canário")

        await client.session.revert.stage({ sessionID, messageID: kept.id, files: false })
        await client.session.revert.commit({ sessionID })
        await settles(sessionID, [reply.id, second.id])

        await client.session.update({ sessionID: fork.id, archived: true })
        await settles(fork.id, [])
        await client.session.remove({ sessionID })
        await settles(sessionID, [])
      })
    }),
  30_000,
)

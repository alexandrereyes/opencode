#!/usr/bin/env bun
/**
 * End to end with real models through the LLM proxy: an audio attachment heard by the model, and a local video
 * watched through `video_view` (docs/video.md), in a server of its own started from this checkout.
 *
 *   bun script/e2e-video.ts --audio <file> [--audio <file>…] --video <file> [--only audio,direct,codemode,deaf]
 *
 * The server runs with a temporary home, database and configuration, a clean environment and no production service:
 * its only provider is the proxy, reached through a relay in this process that counts the requests and records what
 * each one carried (part types and sizes, never contents or URLs). The proxy does not authenticate its clients, so no
 * credential is read. Everything it created is removed at the end; `--keep` leaves it for inspection.
 *
 * Scenarios: `audio`, one prompt per audio file with it attached; `direct`, a prompt naming the video's path in a session
 * without Code Mode; `codemode`, the same with Code Mode; `deaf`, the same with a model that takes images only. It
 * prints one JSON report; judging the answers against what the files contain is left to the reader, except for the
 * words given with `--audio-says` and `--video-says` (comma separated, matched without case), which fail the run
 * when missing.
 */
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { OpenCode } from "@opencode/client"

const args = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    audio: { type: "string", multiple: true },
    video: { type: "string" },
    proxy: { type: "string", default: "http://llm-proxy-svc:8080" },
    model: { type: "string", default: "gpt-6.3-astra" },
    "deaf-model": { type: "string", default: "gpt-6.1-terra" },
    only: { type: "string", default: "audio,direct,codemode,deaf" },
    /** What is asked about the video; the default asks for what is shown, when it changes and what is said. */
    question: { type: "string" },
    "audio-says": { type: "string", default: "" },
    "video-says": { type: "string", default: "" },
    /** Model requests after which the run stops, so a loop cannot spend the subscription. */
    budget: { type: "string", default: "40" },
    keep: { type: "boolean", default: false },
  },
})
const audios = (args.values.audio ?? []).map((file) => path.resolve(file))
const video = args.values.video && path.resolve(args.values.video)
if (!audios.length || !video) throw new Error("Usage: --audio FILE [--audio FILE…] --video FILE")
const proxy = args.values.proxy.replace(/\/+$/, "")
const only = args.values.only.split(",")
const budget = Number(args.values.budget)
const source = path.resolve(import.meta.dirname, "../../..")

type Entry = {
  readonly at: number
  readonly method: string
  readonly path: string
  readonly status: number
  readonly session?: string
  readonly headers: Record<string, string | undefined>
  /** A conversation request: the tools offered and how many parts of each type its input carried. */
  readonly tools?: string[]
  readonly parts?: Record<string, number>
  readonly bytes?: number
  readonly usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }
  /** An apps server request: the JSON-RPC method and, for a call, the tool and its arguments without the pointer. */
  readonly rpc?: string
  readonly tool?: string
  readonly args?: Record<string, unknown>
}
const entries: Entry[] = []
const sessionNames = ["x-session-affinity", "x-opencode-session", "x-session-id", "x-opencode-session-id"]

/** Counts the part types of a Responses input, inside messages and inside function outputs. */
function census(input: unknown) {
  const counts: Record<string, number> = {}
  const add = (type: string) => void (counts[type] = (counts[type] ?? 0) + 1)
  for (const item of Array.isArray(input) ? input : []) {
    if (item.type === "function_call_output" && Array.isArray(item.output))
      for (const part of item.output) add(`output.${part.type}`)
    if (item.type === "message" && Array.isArray(item.content))
      for (const part of item.content) add(`${item.role}.${part.type}`)
    if (item.type === "function_call") add(`call.${item.name}`)
  }
  return counts
}

const relay = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url)
    const conversation = url.pathname.endsWith("/responses")
    if (conversation && entries.filter((item) => item.path.endsWith("/responses")).length >= budget)
      return Response.json({ error: { message: "e2e-video: request budget spent" } }, { status: 400 })
    const body = request.method === "GET" ? undefined : new Uint8Array(await request.arrayBuffer())
    const json =
      body &&
      (await Promise.resolve()
        .then(() => JSON.parse(new TextDecoder().decode(body)))
        .catch(() => undefined))
    const headers = new Headers(request.headers)
    headers.delete("host")
    headers.delete("content-length")
    headers.delete("accept-encoding")
    const upstream = await fetch(proxy + url.pathname + url.search, { method: request.method, headers, body })
    const base = {
      at: Date.now(),
      method: request.method,
      path: url.pathname,
      status: upstream.status,
      session: request.headers.get("x-opencode-session-id") ?? undefined,
      headers: Object.fromEntries(sessionNames.map((name) => [name, request.headers.get(name) ?? undefined])),
    }
    const answer = new Headers(upstream.headers)
    answer.delete("content-encoding")
    answer.delete("content-length")
    if (!conversation || !upstream.body) {
      entries.push({
        ...base,
        ...(url.pathname.endsWith("/ps/mcp") && json
          ? {
              rpc: json.method,
              tool: json.params?.name,
              args: json.params?.arguments && { ...json.params.arguments, source_ref: undefined },
            }
          : {}),
      })
      return new Response(upstream.body, { status: upstream.status, headers: answer })
    }
    // The answer streams through untouched; its usage is read from a copy once it ends.
    const [passed, copy] = upstream.body.tee()
    void new Response(copy).text().then((text) => {
      const done = text
        .split("\n")
        .flatMap((line) => (line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : []))
        .findLast((event) => typeof event.type === "string" && event.type.startsWith("response."))
      entries.push({
        ...base,
        tools: (json?.tools ?? []).map((tool: { name?: string; type: string }) => tool.name ?? tool.type),
        parts: census(json?.input),
        bytes: body?.byteLength,
        usage: done?.response?.usage,
      })
    })
    return new Response(passed, { status: upstream.status, headers: answer })
  },
})

const work = await mkdtemp(path.join(await realpath(os.tmpdir()), "opencode-e2e-video-"))
await chmod(work, 0o700)
const project = path.join(work, "project")
const config = path.join(work, "config/opencode")
await Promise.all(
  [project, config, "home", "xdg/data", "xdg/state", "xdg/cache", "data/opencode"].map((name) =>
    mkdir(path.resolve(work, name), { recursive: true, mode: 0o700 }),
  ),
)
const password = crypto.randomUUID() + crypto.randomUUID()
await Bun.write(path.join(work, "password"), password, { mode: 0o600 })
const entry = (id: string, name: string, input: string[]) => ({
  modelID: id,
  name,
  capabilities: { tools: true, input, output: ["text"] },
  limit: { context: 1_050_000, input: 922_000, output: 128_000 },
  variants: [{ id: "low", settings: { reasoningEffort: "low" } }],
})
await Bun.write(
  path.join(config, "opencode.json"),
  JSON.stringify({
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    providers: {
      "llm-proxy": {
        name: "LLM proxy",
        env: [],
        package: "@opencode/ai/providers/openai/responses",
        settings: {
          baseURL: `${relay.url}backend-api/codex`,
          apiKey: "unused",
          store: false,
          reasoningSummary: "auto",
          include: ["reasoning.encrypted_content"],
        },
        models: {
          hearing: entry(args.values.model, "Hears and sees", ["text", "image", "pdf", "audio"]),
          deaf: entry(args.values["deaf-model"], "Sees only", ["text", "image", "pdf"]),
        },
      },
    },
    model: "llm-proxy/hearing",
  }),
  { mode: 0o600 },
)

const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
const port = listener.port
listener.stop(true)
console.error("Building the custom plugin…")
const built = Bun.spawnSync([process.execPath, "run", "build"], {
  cwd: path.join(source, "packages/plugin-app-custom"),
})
if (built.exitCode !== 0) throw new Error("The plugin build failed")
const commit = new TextDecoder().decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: source }).stdout).trim()
const log = Bun.file(path.join(work, "server.log"))
// Nothing of the caller's environment: an agent's shell carries production's database, hub and keys.
const server = Bun.spawn([process.execPath, path.join(source, "packages/cli/script/custom-server.ts")], {
  cwd: source,
  env: {
    HOME: path.join(work, "home"),
    PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin`,
    TMPDIR: os.tmpdir(),
    XDG_CONFIG_HOME: path.join(work, "config"),
    XDG_DATA_HOME: path.join(work, "xdg/data"),
    XDG_STATE_HOME: path.join(work, "xdg/state"),
    XDG_CACHE_HOME: path.join(work, "xdg/cache"),
    OPENCODE_CUSTOM_HOME: work,
    OPENCODE_CUSTOM_COMMIT: commit,
    OPENCODE_CUSTOM_PORT: String(port),
    OPENCODE_CUSTOM_DB: path.join(work, "data/opencode/custom.db"),
    OPENCODE_DB: path.join(work, "data/opencode/custom.db"),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_CUSTOM_LAUNCHD: "1",
    OPENCODE_WATCH_GATEWAY_PORT: "0",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_LLM_PROXY_URL: relay.url.href.replace(/\/$/, ""),
  },
  stdin: "ignore",
  stdout: log,
  stderr: log,
})

const base = `http://127.0.0.1:${port}`
const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
const client = OpenCode.make({ baseUrl: base, headers })

async function until<T>(read: () => Promise<T | undefined>, timeout: number, what: string) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined)
    if (value !== undefined) return value
    await Bun.sleep(300)
  }
  throw new Error(`Timeout waiting for ${what}; see ${path.join(work, "server.log")}`)
}

type Scenario = {
  readonly name: string
  readonly model: "hearing" | "deaf"
  readonly text: string
  readonly files?: { uri: string; name: string }[]
  /** Denies Code Mode's own tool, which is how a session runs without it. */
  readonly withoutCodeMode?: boolean
  readonly says: string[]
}
const question =
  args.values.question ??
  "Descreva o que aparece no vídeo, dizendo em que segundo a imagem muda, e transcreva palavra por palavra o que é dito nele."
const words = (value: string) => value.split(",").flatMap((item) => (item.trim() ? [item.trim().toLowerCase()] : []))
const scenarios: Scenario[] = [
  ...(await Promise.all(
    audios.map(
      async (audio): Promise<Scenario> => ({
        name: `audio ${path.basename(audio)}`,
        model: "hearing",
        text: "Transcreva palavra por palavra o áudio anexado.",
        files: [
          {
            uri: `data:application/octet-stream;base64,${Buffer.from(await Bun.file(audio).arrayBuffer()).toString("base64")}`,
            name: path.basename(audio),
          },
        ],
        says: words(args.values["audio-says"]),
      }),
    ),
  )),
  {
    name: "direct",
    model: "hearing",
    text: `Attached file: \`${video}\`\n\n${question}`,
    withoutCodeMode: true,
    says: words(args.values["video-says"]),
  },
  {
    name: "codemode",
    model: "hearing",
    text: `Attached file: \`${video}\`\n\n${question}`,
    says: words(args.values["video-says"]),
  },
  { name: "deaf", model: "deaf", text: `Attached file: \`${video}\`\n\n${question}`, says: [] },
]

async function run(scenario: Scenario) {
  const from = entries.length
  const session = await client.session.create({
    location: { directory: project },
    model: { providerID: "llm-proxy", id: scenario.model, variant: "low" },
    // Without Code Mode every tool is a function of its own. `mac_mac_query` is written for scripts (its input is a
    // union at the top level, which function calling refuses), so it is denied along with Code Mode.
    ...(scenario.withoutCodeMode
      ? {
          permissions: [
            { action: "execute", resource: "*", effect: "deny" },
            { action: "mac_mac_query", resource: "*", effect: "deny" },
          ],
        }
      : {}),
  })
  await client.session.prompt({ sessionID: session.id, text: scenario.text, files: scenario.files })
  await client.experimental.session.wait({ sessionID: session.id })
  const messages = (await client.message.list({ sessionID: session.id, order: "asc" })).data
  const assistants = messages.filter((message) => message.type === "assistant")
  const answer = assistants
    .flatMap((message) => message.content.flatMap((item) => (item.type === "text" ? [item.text] : [])))
    .join("\n")
  // Requests still in flight (a title, say) are given a moment to finish before the count.
  await Bun.sleep(1_500)
  const mine = entries
    .slice(from)
    .filter((item) => item.session === session.id || item.headers["x-session-affinity"] === session.id)
  const steps = mine.filter((item) => item.path.endsWith("/responses") && item.tools?.length)
  const other = entries.slice(from).filter((item) => item.path.endsWith("/responses") && !steps.includes(item))
  const sent = mine.filter((item) => !item.path.endsWith("/responses"))
  const missing = scenario.says.filter((word) => !answer.toLowerCase().includes(word))
  return {
    scenario: scenario.name,
    model: `${scenario.model === "hearing" ? args.values.model : args.values["deaf-model"]}#low`,
    passed: missing.length === 0 && steps.every((item) => item.status === 200),
    ...(missing.length ? { missing } : {}),
    answer,
    errors: assistants.flatMap((message) => (message.error ? [message.error] : [])),
    tools: assistants.flatMap((message) =>
      message.content.flatMap((item) =>
        item.type === "tool"
          ? [
              {
                name: item.name,
                input: item.state.input,
                status: item.state.status,
                ...(item.state.status === "error" ? { error: item.state.error } : {}),
                ...(item.state.status === "completed"
                  ? {
                      content: item.state.content.reduce<Record<string, number>>((counts, part) => {
                        const kind = part.type === "text" ? "text" : part.mime
                        return { ...counts, [kind]: (counts[kind] ?? 0) + 1 }
                      }, {}),
                      // The range each audio of the result covers, as the text before it says.
                      audio: item.state.content.flatMap((part) =>
                        part.type === "text" && part.text.startsWith("Audio [") ? [part.text] : [],
                      ),
                    }
                  : {}),
              },
            ]
          : [],
      ),
    ),
    requests: {
      steps: steps.length,
      // Titles and other requests made beside the session's steps, which the budget also counts.
      other: other.length,
      statuses: steps.map((item) => item.status),
      offered: { codemode: steps[0]?.tools?.includes("execute"), video: steps[0]?.tools?.includes("video_view") },
      // What the model was sent in the last step: the whole conversation, so every earlier part is counted too.
      lastInput: steps.at(-1)?.parts,
      lastBytes: steps.at(-1)?.bytes,
      tokens: steps.reduce(
        (sum, item) => ({
          input: sum.input + (item.usage?.input_tokens ?? 0),
          cached: sum.cached + (item.usage?.input_tokens_details?.cached_tokens ?? 0),
          output: sum.output + (item.usage?.output_tokens ?? 0),
        }),
        { input: 0, cached: 0, output: 0 },
      ),
    },
    connector: {
      requests: sent.map((item) => `${item.status} ${item.rpc ?? item.path.replace(/file_[^/]+/, "file_…")}`),
      calls: sent.filter((item) => item.rpc === "tools/call").map((item) => ({ tool: item.tool, ...item.args })),
      // The upload and the connector calls carry the session headers of the conversation's own requests.
      sameSession: sent.every((item) => sessionNames.every((name) => item.headers[name] === steps[0]?.headers[name])),
    },
  }
}

const reports = []
try {
  await until(
    async () =>
      (await fetch(`${base}/api/info`, { headers, signal: AbortSignal.timeout(2_000) })).ok ? true : undefined,
    90_000,
    "the server",
  )
  await until(
    async () => {
      // Asked of the project's Location, which starts the plugin instance the sessions below will use.
      const response = await fetch(
        `${base}/api/rpc/custom.preferences/get?${new URLSearchParams({ "location[directory]": project })}`,
        {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        },
      )
      return (await response.json()).output === undefined ? undefined : true
    },
    60_000,
    "the custom plugin",
  )
  // The plugin offers the video tool once it found the connector, in the background; a prompt sent earlier would not
  // have the tool.
  await until(
    async () => (entries.some((item) => item.rpc === "tools/list" && item.status === 200) ? true : undefined),
    60_000,
    "the plugin to look for the video connector",
  )
  await Bun.sleep(500)
  for (const scenario of scenarios.filter((item) => only.includes(item.name.split(" ")[0]))) {
    console.error(`Running ${scenario.name}…`)
    reports.push(await run(scenario))
  }
} finally {
  server.kill("SIGTERM")
  await server.exited
  relay.stop(true)
  if (!args.values.keep) await rm(work, { recursive: true, force: true })
}
console.log(
  JSON.stringify(
    {
      commit,
      proxy,
      modelRequests: entries.filter((item) => item.path.endsWith("/responses")).length,
      ...(args.values.keep ? { work } : {}),
      scenarios: reports,
    },
    null,
    2,
  ),
)
if (reports.some((report) => !report.passed)) process.exit(1)

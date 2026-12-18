import { Effect } from "effect"

/** A 1×1 PNG and a WAV of four silent samples, as the connector's frame and audio blocks. */
export const frame = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
export const sound = Buffer.from([
  ...Buffer.from("RIFF"),
  ...[44, 0, 0, 0],
  ...Buffer.from("WAVEfmt "),
  ...[16, 0, 0, 0, 1, 0, 1, 0, 0xc0, 0x5d, 0, 0, 0x80, 0xbb, 0, 0, 2, 0, 16, 0],
  ...Buffer.from("data"),
  ...[8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
]).toString("base64")

export const videoTool = "video_understanding.video_view"

/** What the apps server lists besides the video tool: connectors of the account that must never be called. */
const others = ["gmail.send_email", "github.create_issue", "google_drive.search", "video_understanding.video_tool_info"]

const framesPerPage = 12
const secondsPerAudio = 10

type Recorded = {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  /** The JSON-RPC method, and the tool and arguments of a `tools/call`. */
  readonly rpc?: string
  readonly tool?: string
  readonly args?: Record<string, unknown>
}

/**
 * The llm-proxy as the video tool uses it, on loopback: the three-step upload of the subscription's file storage (the
 * signed URL is another path of this server), and the apps server as MCP over HTTP, answering in JSON or as an event
 * stream. It is stricter than the real one where a client could slip: it hands out an MCP session and refuses
 * requests without it, checks the signed URL's query and the upload's size, and ties a cursor to its arguments.
 */
export const videoProxy = Effect.acquireRelease(
  Effect.sync(() => {
    const requests: Recorded[] = []
    const files = new Map<string, { name: string; size: number; bytes?: Uint8Array; ready: boolean }>()
    const state = {
      /** Tools the apps server lists, over two pages. */
      tools: [...others.slice(0, 2), videoTool, ...others.slice(2)],
      /** Answers of the apps server as an event stream, the real server's choice for calls; false for plain JSON. */
      stream: true,
      /** Times a finished upload answers "retry" before "success". */
      retries: 0,
      /** File IDs the connector refuses as not belonging to the account, as an expired or foreign file. */
      unreadable: new Set<string>(),
      /** Refuses every file as undecodable. */
      undecodable: false,
      /** Seconds of the video every upload holds. */
      seconds: 30,
      /** HTTP status forced on a path, to stand for a proxy or storage failure, and the proxy's reason for it. */
      status: new Map<string, number>(),
      reason: undefined as { code: string; message: string } | undefined,
      /** A body that is not a JSON-RPC answer, for the apps server's calls. */
      garbled: false,
      /**
       * The model behind the proxy, for tests that run a whole conversation: the Responses events answering a request
       * body. Without it the proxy serves no conversation.
       */
      model: undefined as ((body: Record<string, any>) => ReadonlyArray<Record<string, unknown>>) | undefined,
    }
    const conversations: { readonly headers: Record<string, string>; readonly body: Record<string, any> }[] = []
    let nextFile = 0
    const mcpSession = "mcp-session-fixture"

    const rpc = (id: unknown, payload: Record<string, unknown>) => {
      const message = JSON.stringify({ jsonrpc: "2.0", id, ...payload })
      if (!state.stream) return Response.json(JSON.parse(message))
      // A notification first: the answer is the event that carries the request's ID.
      const notice = JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })
      return new Response(`event: message\ndata: ${notice}\n\nevent: message\ndata: ${message}\n\n`, {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })
    }
    const refused = (id: unknown, text: string, structured: Record<string, unknown>) =>
      rpc(id, { result: { content: [{ type: "text", text }], structuredContent: structured, isError: true } })

    const viewed = (id: unknown, args: Record<string, unknown>) => {
      const fileID = String(args.source_ref).replace("sediment://", "")
      const file = files.get(fileID)
      if (!file?.ready || state.unreadable.has(fileID))
        return refused(id, "The video must be an authorized personal upload belonging to this account.", {
          error: { message: "The video must be an authorized personal upload belonging to this account." },
          error_code: "INVALID_ARGUMENT",
        })
      if (state.undecodable)
        return refused(id, "The video could not be read or decoded. Try a personal MP4 or WebM attachment.", {
          error_code: "INVALID_ARGUMENT",
        })
      const { cursor, ...window } = args
      const token = Bun.hash(JSON.stringify(window)).toString(16)
      const [owner, offset] = typeof cursor === "string" ? cursor.split(".") : [token, "0"]
      if (owner !== token)
        return refused(id, "Parameters failed connector schema validation: cursor does not match the window", {
          error_code: "INVALID_ARGUMENT",
          error_data: { reason: "INVALID_PARAMETERS" },
        })
      const start = typeof args.start === "number" ? args.start : 0
      const end = typeof args.end === "number" ? args.end : state.seconds
      const fps = typeof args.fps === "number" ? args.fps : 1
      const modalities = Array.isArray(args.modalities) ? args.modalities : ["frames"]
      const all = modalities.includes("frames")
        ? Array.from({ length: Math.ceil((end - start) * fps) }, (_, index) => start + index / fps)
        : []
      const page = all.slice(Number(offset), Number(offset) + framesPerPage)
      const more = Number(offset) + framesPerPage < all.length
      const from = page[0] ?? start
      const until = more ? (page.at(-1) ?? end) : end
      const audio = modalities.includes("audio")
        ? Array.from(
            { length: Math.ceil((until - from) / secondsPerAudio) },
            (_, index) => from + index * secondsPerAudio,
          )
        : []
      return rpc(id, {
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                duration_seconds: state.seconds,
                width: 640,
                height: 360,
                source_fps: 10,
                has_audio: true,
                window_seconds: [start, end],
                frame_count: page.length,
                audio_status: modalities.includes("audio") ? "present" : "not_requested",
                next_cursor: more ? `${token}.${Number(offset) + framesPerPage}` : null,
              }),
            },
            ...page.flatMap((second) => [
              { type: "text", text: `Frame at ${second.toFixed(9)} seconds.` },
              { type: "image", data: frame, mimeType: "image/png" },
            ]),
            ...audio.flatMap((second) => [
              {
                type: "text",
                text: `Audio [${second.toFixed(3)}s, ${Math.min(second + secondsPerAudio, until).toFixed(3)}s]`,
              },
              { type: "audio", data: sound, mimeType: "audio/wav" },
            ]),
          ],
          isError: false,
          structuredContent: null,
        },
      })
    }

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        const headers = Object.fromEntries(request.headers)
        const forced = state.status.get(url.pathname)
        const body =
          request.method === "POST" ? ((await request.json().catch(() => undefined)) as Record<string, any>) : undefined
        if (url.pathname === "/backend-api/codex/responses" && state.model && body) {
          conversations.push({ headers, body })
          return new Response(
            state
              .model(body)
              .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        }
        const call = url.pathname === "/backend-api/ps/mcp" ? body : undefined
        requests.push({
          method: request.method,
          path: url.pathname,
          headers,
          ...(call ? { rpc: call.method, tool: call.params?.name, args: call.params?.arguments } : {}),
        })
        if (forced)
          return state.reason
            ? Response.json({ error: { type: "invalid_request_error", ...state.reason } }, { status: forced })
            : new Response("forced failure", { status: forced })

        if (url.pathname === "/backend-api/files" && request.method === "POST") {
          const fileID = `file_${String(++nextFile).padStart(8, "0")}`
          files.set(fileID, { name: body?.file_name, size: body?.file_size, ready: false })
          if (body?.use_case !== "codex") return new Response("unknown use case", { status: 400 })
          return Response.json({
            status: "success",
            file_id: fileID,
            upload_url: `${url.origin}/blob/${fileID}?sig=signed-${fileID}`,
          })
        }
        const blob = /^\/blob\/(file_\d+)$/.exec(url.pathname)?.[1]
        if (blob && request.method === "PUT") {
          const file = files.get(blob)
          const bytes = new Uint8Array(await request.arrayBuffer())
          if (!file || url.searchParams.get("sig") !== `signed-${blob}`)
            return new Response("forbidden", { status: 403 })
          if (headers["x-ms-blob-type"] !== "BlockBlob" || bytes.byteLength !== file.size)
            return new Response("bad upload", { status: 400 })
          file.bytes = bytes
          return new Response(null, { status: 201 })
        }
        const finished = /^\/backend-api\/files\/(file_\d+)\/uploaded$/.exec(url.pathname)?.[1]
        if (finished && request.method === "POST") {
          const file = files.get(finished)
          if (!file?.bytes) return Response.json({ status: "error", error_message: "the bytes never arrived" })
          if (state.retries-- > 0) return Response.json({ status: "retry" })
          file.ready = true
          return Response.json({
            status: "success",
            download_url: `${url.origin}/blob/${finished}`,
            file_name: file.name,
          })
        }

        if (call) {
          if (state.garbled)
            return new Response("<html>bad gateway</html>", { headers: { "content-type": "text/html" } })
          if (call.method === "initialize")
            return Response.json(
              { jsonrpc: "2.0", id: call.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } },
              { headers: { "mcp-session-id": mcpSession } },
            )
          if (headers["mcp-session-id"] !== mcpSession) return new Response("no MCP session", { status: 400 })
          if (call.method === "notifications/initialized") return new Response(null, { status: 202 })
          if (call.method === "tools/list") {
            const half = Math.ceil(state.tools.length / 2)
            const second = call.params?.cursor === "page-2"
            return rpc(call.id, {
              result: {
                tools: (second ? state.tools.slice(half) : state.tools.slice(0, half)).map((name) => ({
                  name,
                  inputSchema: { type: "object" },
                })),
                ...(second ? {} : { nextCursor: "page-2" }),
              },
            })
          }
          if (call.method === "tools/call") {
            if (call.params?.name !== videoTool || !state.tools.includes(videoTool))
              return rpc(call.id, {
                error: { code: -32001, message: "Unknown tool", data: { name: call.params?.name } },
              })
            return viewed(call.id, call.params.arguments ?? {})
          }
          return rpc(call.id, { error: { code: -32601, message: "Method not found" } })
        }
        return new Response("not found", { status: 404 })
      },
    })

    return {
      url: server.url.href.replace(/\/$/, ""),
      state,
      /** What the video tool sent: uploads and apps server requests. */
      requests,
      /** The conversation's own requests to the model. */
      conversations,
      files,
      /** Uploads created so far. */
      uploads: () => requests.filter((item) => item.path === "/backend-api/files").length,
      /** Arguments of each call of the video tool, in order. */
      views: () => requests.flatMap((item) => (item.rpc === "tools/call" && item.args ? [item.args] : [])),
      /** Every tool of the apps server that was called. */
      called: () => requests.flatMap((item) => (item.rpc === "tools/call" ? [item.tool] : [])),
      stop: () => server.stop(true),
    }
  }),
  (proxy) => Effect.promise(() => proxy.stop()),
)
export type VideoProxy = Effect.Success<typeof videoProxy>

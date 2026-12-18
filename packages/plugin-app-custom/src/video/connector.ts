import { Clock, Duration, Effect, Option, Schema } from "effect"
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http"

/** The only tool of the apps server this module ever calls. */
export const connectorTool = "video_understanding.video_view"

export const limits = {
  /** What the subscription's file storage accepts for one upload. */
  uploadBytes: 512 * 1024 * 1024,
  /** The storage drops an upload after seven days; an hour less, so a file is never used at the edge. */
  uploadLifetime: Duration.hours(7 * 24 - 1),
  /** Creating and finalizing an upload, and the apps server handshake and tool list; the proxy gives them 30 seconds. */
  request: Duration.seconds(60),
  /** Sending the file to the signed URL. */
  blob: Duration.minutes(5),
  /** How long a finished upload may answer "retry" before it counts as failed, and the pause between checks. */
  finalize: Duration.seconds(30),
  finalizePause: Duration.millis(250),
  /**
   * One tool call: the apps server may answer only when the video was processed. The proxy gives it five minutes; a
   * little more here, so that the proxy's own answer is what gets reported.
   */
  call: Duration.seconds(330),
  /** Pages of the apps server's tool list read while looking for the video tool. */
  listPages: 20,
}

/**
 * `unreachable`: the proxy, the storage or the apps server did not answer as expected. `missing`: the apps server
 * answered and does not offer the video tool. `rejected`: the video tool refused the call; `parameters` says it refused
 * the arguments themselves, so sending the file again cannot help.
 */
export class ConnectorError extends Schema.TaggedError<ConnectorError>()("Video.ConnectorError", {
  kind: Schema.Literals(["unreachable", "missing", "rejected"]),
  message: Schema.String,
  parameters: Schema.optional(Schema.Boolean),
}) {}

/** Where the proxy is and the session headers every request of one conversation carries. */
export type Route = {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

export type Block =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "media"; readonly mime: string; readonly data: string }

const unreachable = (message: string) => new ConnectorError({ kind: "unreachable", message })

const send = Effect.fnUntraced(function* (
  what: string,
  request: HttpClientRequest.HttpClientRequest,
  timeout: Duration.Duration,
) {
  const http = yield* HttpClient.HttpClient
  return yield* http.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({ status: response.status, headers: response.headers, text })),
    ),
    Effect.timeout(timeout),
    // The cause may quote a signed URL, so only what failed is reported.
    Effect.mapError((error) =>
      unreachable(
        error._tag === "TimeoutError"
          ? `${what} did not answer within ${Duration.toSeconds(timeout)} seconds.`
          : `${what} could not be reached.`,
      ),
    ),
  )
})

const decodeJson = <A>(schema: Schema.Codec<A, unknown>, text: string) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text)

const Refusal = Schema.Struct({
  error: Schema.Struct({ code: Schema.optional(Schema.String), message: Schema.optional(Schema.String) }),
})

/** An HTTP status with the proxy's own reason when it gave one, such as a billing mode these routes do not serve. */
const refusal = (response: { readonly status: number; readonly text: string }) => {
  const reason = Option.getOrUndefined(decodeJson(Refusal, response.text))?.error
  const detail = [reason?.code, reason?.message].filter((item) => item !== undefined).join(", ")
  return `HTTP ${response.status}${detail ? `: ${detail}` : ""}`
}

const Created = Schema.Struct({
  file_id: Schema.String,
  upload_url: Schema.String,
  upload_headers: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
})
const Finalized = Schema.Struct({
  status: Schema.String,
  error_message: Schema.optional(Schema.NullOr(Schema.String)),
})

/**
 * Sends a local file to the subscription's storage the way the official client does: the proxy creates the upload,
 * the bytes go straight to the signed URL it returns, and the proxy finalizes it. Returns the file ID.
 */
export const upload = Effect.fn("Video.upload")(function* (
  route: Route,
  file: { readonly path: string; readonly name: string; readonly size: number },
) {
  const files = `${route.url}/backend-api/files`
  const created = yield* send(
    "The file storage",
    HttpClientRequest.post(files).pipe(
      HttpClientRequest.setHeaders(route.headers),
      HttpClientRequest.bodyJsonUnsafe({ file_name: file.name, file_size: file.size, use_case: "codex" }),
    ),
    limits.request,
  )
  const target = decodeJson(Created, created.text)
  if (created.status !== 200 || Option.isNone(target))
    return yield* unreachable(`The file storage refused the upload (${refusal(created)}).`)
  // The signed URL is a credential of its own: it gets no session header and is never logged.
  const sent = yield* send(
    "The file storage",
    HttpClientRequest.put(target.value.upload_url).pipe(
      HttpClientRequest.setHeaders({ "x-ms-blob-type": "BlockBlob", ...target.value.upload_headers }),
      HttpClientRequest.setBody(HttpBody.raw(Bun.file(file.path), { contentLength: file.size })),
    ),
    limits.blob,
  )
  if (sent.status < 200 || sent.status >= 300)
    return yield* unreachable(`The file storage refused the video's bytes (HTTP ${sent.status}).`)
  const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(limits.finalize)
  const finalize: Effect.Effect<string, ConnectorError, HttpClient.HttpClient> = Effect.gen(function* () {
    const finalized = yield* send(
      "The file storage",
      HttpClientRequest.post(`${files}/${encodeURIComponent(target.value.file_id)}/uploaded`).pipe(
        HttpClientRequest.setHeaders(route.headers),
        HttpClientRequest.bodyJsonUnsafe({}),
      ),
      limits.request,
    )
    const state = decodeJson(Finalized, finalized.text)
    if (finalized.status !== 200 || Option.isNone(state))
      return yield* unreachable(`The file storage could not finish the upload (${refusal(finalized)}).`)
    if (state.value.status === "success") return target.value.file_id
    if (state.value.status !== "retry")
      return yield* unreachable(
        `The file storage could not finish the upload: ${state.value.error_message ?? state.value.status}.`,
      )
    if ((yield* Clock.currentTimeMillis) >= deadline)
      return yield* unreachable("The file storage did not make the upload ready in time.")
    yield* Effect.sleep(limits.finalizePause)
    return yield* finalize
  })
  return yield* finalize
})

const Message = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
})
const Listed = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String })),
  nextCursor: Schema.optional(Schema.NullOr(Schema.String)),
})
const Called = Schema.Struct({
  isError: Schema.optional(Schema.NullOr(Schema.Boolean)),
  content: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.String,
          text: Schema.optional(Schema.String),
          data: Schema.optional(Schema.String),
          mimeType: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
  structuredContent: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        error_data: Schema.optional(Schema.NullOr(Schema.Struct({ reason: Schema.optional(Schema.String) }))),
      }),
    ),
  ),
})

/** Unknown tool or method in JSON-RPC, as the apps server answers for a tool it does not offer. */
const notOffered = new Set([-32001, -32601])

/**
 * One MCP conversation with the apps server over HTTP: the handshake, then the requests `use` makes. The server
 * answers in JSON or as an event stream, and may hand out a session ID that later requests carry.
 */
const connect = <A>(
  route: Route,
  use: (
    request: (
      method: string,
      params: unknown,
      timeout: Duration.Duration,
    ) => Effect.Effect<unknown, ConnectorError, HttpClient.HttpClient>,
  ) => Effect.Effect<A, ConnectorError, HttpClient.HttpClient>,
) =>
  Effect.gen(function* () {
    let session: string | undefined
    let next = 0
    const post = (body: Record<string, unknown>, timeout: Duration.Duration) =>
      send(
        "The video connector",
        HttpClientRequest.post(`${route.url}/backend-api/ps/mcp`).pipe(
          HttpClientRequest.setHeaders({
            ...route.headers,
            accept: "application/json, text/event-stream",
            "x-openai-product-sku": "codex",
            originator: "codex_cli_rs",
            ...(session ? { "mcp-session-id": session } : {}),
          }),
          HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...body }),
        ),
        timeout,
      ).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            session = response.headers["mcp-session-id"] ?? session
          }),
        ),
      )
    const request = Effect.fnUntraced(function* (method: string, params: unknown, timeout: Duration.Duration) {
      const id = ++next
      const response = yield* post({ id, method, params }, timeout)
      if (response.status < 200 || response.status >= 300)
        return yield* unreachable(`The video connector answered ${refusal(response)}.`)
      // An event stream may carry other messages; the answer is the one with this request's ID.
      const texts = (response.headers["content-type"] ?? "").includes("text/event-stream")
        ? response.text.split(/\r?\n\r?\n/).map((event) =>
            event
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n"),
          )
        : [response.text]
      const message = texts.flatMap((text) => Option.toArray(decodeJson(Message, text))).find((item) => item.id === id)
      if (!message) return yield* unreachable("The video connector sent an answer this server cannot read.")
      if (message.error)
        return yield* new ConnectorError({
          kind: notOffered.has(message.error.code) ? "missing" : "unreachable",
          message: `The video connector refused the request: ${message.error.message}.`,
        })
      return message.result
    })
    yield* request(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode", version: "1" } },
      limits.request,
    )
    yield* post({ method: "notifications/initialized" }, limits.request)
    return yield* use(request)
  })

/** Whether the apps server offers the video tool to the account that answers this route. */
export const offered = Effect.fn("Video.offered")(function* (route: Route) {
  return yield* connect(route, (request) => {
    const page = (
      cursor: string | undefined,
      left: number,
    ): Effect.Effect<boolean, ConnectorError, HttpClient.HttpClient> =>
      Effect.gen(function* () {
        const listed = Schema.decodeUnknownOption(Listed)(
          yield* request("tools/list", cursor ? { cursor } : {}, limits.request),
        )
        if (Option.isNone(listed))
          return yield* unreachable("The video connector sent a tool list this server cannot read.")
        if (listed.value.tools.some((tool) => tool.name === connectorTool)) return true
        if (!listed.value.nextCursor || left <= 1) return false
        return yield* page(listed.value.nextCursor, left - 1)
      })
    return page(undefined, limits.listPages)
  })
})

/** Calls the video tool, and nothing else, and returns its blocks in order. */
export const view = Effect.fn("Video.view")(function* (route: Route, args: Readonly<Record<string, unknown>>) {
  return yield* connect(route, (request) =>
    Effect.gen(function* () {
      const called = Schema.decodeUnknownOption(Called)(
        yield* request("tools/call", { name: connectorTool, arguments: args }, limits.call),
      )
      if (Option.isNone(called)) return yield* unreachable("The video connector sent a result this server cannot read.")
      const content = called.value.content ?? []
      if (called.value.isError)
        return yield* new ConnectorError({
          kind: "rejected",
          message:
            content
              .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
              .join("\n")
              .trim() || "The video connector reported an error without a message.",
          parameters: called.value.structuredContent?.error_data?.reason === "INVALID_PARAMETERS",
        })
      return content.map((block): Block => {
        if (block.type === "text" && block.text !== undefined) return { type: "text", text: block.text }
        if ((block.type === "image" || block.type === "audio") && block.data && block.mimeType)
          return { type: "media", mime: block.mimeType, data: block.data }
        return { type: "text", text: `[The video connector sent a ${block.type} block this server cannot pass on.]` }
      })
    }),
  )
})

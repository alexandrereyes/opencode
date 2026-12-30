import { MessagePage } from "@opencode/plugin/message"
import type { Plugin } from "@opencode/plugin/effect"
import { AbsolutePath, PositiveInt } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Schema } from "effect"

/** Another server to run the tool on; the tools that find, read and message sessions take it. */
export const server = Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
  description:
    "Another of Alexandre's OpenCode servers, by the ID or name a session reference gives. Omit for this server.",
})

export const ReadInput = Schema.Struct({
  sessionID: Session.ID,
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(50))).annotate({
    description: "Maximum number of messages to return. Defaults to 20 and cannot exceed 50.",
  }),
  cursor: Schema.optionalKey(SessionMessage.ID).annotate({
    description: "The next cursor from a previous call, used to read older messages.",
  }),
  server,
})

const ReadMessage = Schema.Struct({
  id: SessionMessage.ID,
  type: Schema.String,
  text: Schema.String,
  truncated: Schema.optionalKey(Schema.Boolean),
})

export const ReadOutput = Schema.Struct({
  session: Schema.Struct({ id: Session.ID, title: Schema.optionalKey(Schema.String), directory: AbsolutePath }),
  messages: Schema.Array(ReadMessage),
  next: Schema.optionalKey(SessionMessage.ID),
})

const MaxReadCharacters = 20_000

export type ReadContext = {
  session: Pick<Plugin.Context["session"], "get">
  message: Pick<Plugin.Context["message"], "list">
}

export const readDescription =
  "Read a bounded page of an existing OpenCode session. Results are newest-first, contain compact textual message content, and cap returned message text at 20,000 characters. Pass next as cursor to read older messages."

/** `tools.sessions.read`, formerly `tools.opencode.session_read`; any session, including the caller's own, is readable. */
export const readSession = Effect.fn("Sessions.read")(
  function* (ctx: ReadContext, input: typeof ReadInput.Type) {
    const session = yield* ctx.session.get({ sessionID: input.sessionID })
    const limit = input.limit ?? 20
    const page = yield* ctx.message.list({
      sessionID: input.sessionID,
      limit,
      ...(input.cursor
        ? { cursor: MessagePage.Cursor.make({ id: input.cursor, order: "desc", direction: "next" }) }
        : {}),
    })
    const compact = page.data.reduce(
      (result, message) => {
        if (result.exhausted) return result
        const text = sessionMessageText(message)
        if (!text) return { ...result, cursor: message.id }
        const remaining = MaxReadCharacters - result.size
        if (remaining <= 0) return { ...result, exhausted: true }
        const value = text.slice(0, remaining)
        return {
          messages: [
            ...result.messages,
            {
              id: message.id,
              type: message.type,
              text: value,
              ...(value.length < text.length ? { truncated: true } : {}),
            },
          ],
          size: result.size + value.length,
          cursor: message.id,
          exhausted: value.length < text.length || result.size + value.length >= MaxReadCharacters,
        }
      },
      {
        messages: [] as Array<typeof ReadMessage.Type>,
        size: 0,
        cursor: undefined as SessionMessage.ID | undefined,
        exhausted: false,
      },
    )
    return {
      session: {
        id: session.id,
        ...(session.title ? { title: session.title } : {}),
        directory: session.location.directory,
      },
      messages: compact.messages,
      ...(compact.cursor && (compact.exhausted || page.data.length === limit) ? { next: compact.cursor } : {}),
    }
  },
  (effect, _, input) => effect.pipe(Effect.mapError(() => new Error(`Unable to read session ${input.sessionID}`))),
)

/** Visible text of one message; failed and interrupted runs are reported so readers see why a session stopped. */
export function sessionMessageText(message: SessionMessage.Info) {
  if (message.type === "user" || message.type === "synthetic" || message.type === "system" || message.type === "skill")
    return message.text
  if (message.type === "assistant")
    return message.content
      .flatMap((part) => {
        if (part.type === "text") return [part.text]
        if (part.type === "tool") return [`[tool ${part.name}: ${part.state.status}]`]
        return []
      })
      .join("\n")
  if (message.type === "shell") return `$ ${message.command}`
  if (message.type === "compaction" && message.status !== "failed") return message.summary
  if (message.type === "idle" && message.outcome === "failed")
    return `[run failed${message.error ? `: ${message.error.message}` : ""}]`
  if (message.type === "idle" && message.outcome === "interrupted") return "[run interrupted]"
  return ""
}

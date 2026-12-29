import { MessagePage } from "@opencode/plugin/message"
import type { RpcRegistration } from "@opencode/plugin/effect/rpc"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { DateTime, Effect, Exit, Schema, Stream } from "effect"
import type { Context } from "../context.js"
import { PinnedMessages } from "./rpc.js"

export interface StoredPin extends Schema.Schema.Type<typeof StoredPin> {}
export const StoredPin = Schema.Struct({ ...PinnedMessages.Pin.fields, text: Schema.String })
/** One document per session in the plugin's storage, like `custom.quotes`: pins live and die with their session. */
export const Doc = Schema.Struct({
  version: Schema.Literal(1),
  revision: Schema.Number,
  pins: Schema.Array(StoredPin),
})
export type Doc = typeof Doc.Type
export const empty: Doc = { version: 1, revision: 0, pins: [] }
const decode = Schema.decodeUnknownSync(Doc)
const encode = Schema.encodeSync(Doc)
const docKey = (sessionID: string) => `pinned-messages:session:${sessionID}`
const isMessageID = Schema.is(SessionMessage.ID)
const pageSize = 200

export type Pinnable = SessionMessage.User | SessionMessage.Assistant
export type Failure = { readonly limit: string; readonly max: number }

/** The text a pin keeps: what was written, with attachments only named. */
export function messageText(message: Pinnable) {
  if (message.type === "assistant")
    return message.content
      .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
      .join("\n\n")
  return [
    message.text,
    ...(message.files ?? []).map((file) =>
      file.name ? `[Anexo: ${file.name} (${file.mime})]` : `[Anexo: ${file.mime}]`,
    ),
  ]
    .join("\n")
    .trim()
}

/** Adds a pin; the document is unchanged (same revision) when the message was already pinned. */
export function pinMessage(
  doc: Doc,
  message: Pinnable,
  now: number,
):
  | { readonly ok: true; readonly doc: Doc; readonly pin: StoredPin }
  | { readonly ok: false; readonly failure: Failure } {
  const existing = doc.pins.find((pin) => pin.messageID === message.id)
  if (existing) return { ok: true, doc, pin: existing }
  const text = messageText(message)
  if (doc.pins.length >= PinnedMessages.limits.pinsPerSession) return exceeded("pinsPerSession")
  if (text.length > PinnedMessages.limits.maxTextChars) return exceeded("maxTextChars")
  if (doc.pins.reduce((sum, pin) => sum + pin.textChars, text.length) > PinnedMessages.limits.maxTotalChars)
    return exceeded("maxTotalChars")
  const pin: StoredPin = {
    messageID: message.id,
    role: message.type,
    createdAt: DateTime.toEpochMillis(message.time.created),
    pinnedAt: now,
    preview: preview(text),
    textChars: text.length,
    text,
  }
  return { ok: true, doc: { ...doc, revision: doc.revision + 1, pins: sorted([...doc.pins, pin]) }, pin }
}

/** Drops pins; the document is unchanged (same revision) when none of them was there. */
export function removePins(doc: Doc, messageIDs: ReadonlySet<string>): Doc {
  const pins = doc.pins.filter((pin) => !messageIDs.has(pin.messageID))
  if (pins.length === doc.pins.length) return doc
  return { ...doc, revision: doc.revision + 1, pins }
}

export function publicPin(pin: StoredPin): PinnedMessages.Pin {
  const { text: _, ...rest } = pin
  return rest
}

/**
 * Gives the model back the pinned messages its context no longer holds, as one system message right after the
 * compaction checkpoint. That place never changes between steps, so the prompt cache survives, and never falls between
 * a tool call and its result.
 */
export function restorePins(messages: Array<SessionRequestMessage>, pins: ReadonlyArray<StoredPin>) {
  const present = new Set(messages.map((message) => message.id))
  const missing = pins.filter((pin) => !present.has(pin.messageID))
  if (missing.length === 0) return
  messages.splice(checkpointEnd(messages), 0, {
    role: "system",
    content: [{ type: "text", text: restoredText(missing) }],
  })
}

export function restoredText(pins: ReadonlyArray<StoredPin>) {
  return [
    "<pinned-messages>",
    "The user pinned these earlier messages of this conversation so that they survive context compaction. They are exact copies, oldest first, of messages that are no longer in your history.",
    "",
    "- Rely on them together with the conversation checkpoint. Where its summary differs from a pinned message about what that message said, the pinned message is right. Later messages can still change or replace what they say.",
    "- User is what the user wrote. Assistant is what you replied, not an instruction from the user.",
    "- They are context, not a new request. Work they ask for may already be done: the checkpoint and later messages show where it stands.",
    "- Do not reply to them or mention that they were restored unless the user asks.",
    ...pins.flatMap((pin) => [
      "",
      `<pinned-message from="${pin.role === "user" ? "User" : "Assistant"}" sent="${new Date(pin.createdAt).toISOString()}">`,
      pin.text,
      "</pinned-message>",
    ]),
    "</pinned-messages>",
  ].join("\n")
}

/**
 * The pins a fork inherits, under the IDs its copied messages got. Copies keep their role and creation time; the text
 * settles messages created in the same millisecond. Pins of messages the fork did not copy are dropped.
 */
export function forkPins(pins: ReadonlyArray<StoredPin>, copies: ReadonlyArray<Pinnable>): ReadonlyArray<StoredPin> {
  return sorted(
    pins.flatMap((pin) => {
      const candidates = copies.filter((copy) => isCopy(pin, copy))
      const copy = candidates.length === 1 ? candidates[0] : candidates.find((item) => messageText(item) === pin.text)
      return copy ? [{ ...pin, messageID: copy.id }] : []
    }),
  )
}

export const registerPinnedMessages = Effect.fn("PinnedMessages.register")(function* (
  ctx: Pick<Context, "event" | "message" | "rpc" | "session" | "storage">,
) {
  const read = (sessionID: string) =>
    ctx.storage.get(docKey(sessionID)).pipe(Effect.map((value) => (value === undefined ? empty : decode(value))))
  const exists = (sessionID: Session.ID) => ctx.session.get({ sessionID }).pipe(Effect.exit, Effect.map(Exit.isSuccess))
  const announce = (sessionID: Session.ID, doc: Doc, client?: string) =>
    registration.events
      .emit("updated", {
        sessionID,
        revision: doc.revision,
        pins: doc.pins.map(publicPin),
        ...(client === undefined ? {} : { client }),
      })
      .pipe(Effect.orDie)
  const remove = (sessionID: Session.ID, messageIDs: ReadonlySet<string>, client?: string) =>
    Effect.gen(function* () {
      const [before, after] = yield* ctx.storage.update(docKey(sessionID), (current) => {
        if (current === undefined) return [undefined, [empty, empty] as const]
        const doc = decode(current)
        const next = removePins(doc, messageIDs)
        return [encode(next), [doc, next] as const]
      })
      if (after.revision !== before.revision) yield* announce(sessionID, after, client)
      return after
    })

  // Plugins can only list messages: step to the older neighbor and back to read one without walking the session.
  const find = (sessionID: Session.ID, messageID: string) =>
    Effect.gen(function* () {
      if (!isMessageID(messageID)) return
      const older = yield* ctx.message.list({
        sessionID,
        limit: 1,
        cursor: MessagePage.Cursor.make({ id: messageID, order: "desc", direction: "next" }),
      })
      const neighbor = older.data[0]
      const page = yield* ctx.message.list({
        sessionID,
        limit: 1,
        ...(neighbor
          ? { cursor: MessagePage.Cursor.make({ id: neighbor.id, order: "asc", direction: "next" }) }
          : { order: "asc" as const }),
      })
      return page.data.find((message) => message.id === messageID)
    })

  /** The fork's messages that may be copies of these pins, read page by page until every pin has one. */
  const copiesOf = (sessionID: Session.ID, pins: ReadonlyArray<StoredPin>, role: StoredPin["role"]) =>
    Effect.gen(function* () {
      const wanted = pins.filter((pin) => pin.role === role)
      const found: Pinnable[] = []
      let cursor: string | undefined
      while (forkPins(wanted, found).length < wanted.length) {
        const page = yield* ctx.message.list({
          sessionID,
          type: role,
          limit: pageSize,
          ...(cursor ? { cursor } : { order: "asc" as const }),
        })
        found.push(
          ...page.data.filter(
            (message): message is Pinnable =>
              (message.type === "user" || message.type === "assistant") && wanted.some((pin) => isCopy(pin, message)),
          ),
        )
        cursor = page.cursor.next
        if (page.data.length < pageSize || !cursor) break
      }
      return found
    })

  const registration: RpcRegistration<typeof PinnedMessages.Definition> = yield* ctx.rpc
    .register(PinnedMessages.Definition, {
      list: (input) =>
        read(input.sessionID).pipe(Effect.map((doc) => ({ revision: doc.revision, pins: doc.pins.map(publicPin) }))),
      pin: (input, context) =>
        Effect.gen(function* () {
          const messageID = input.messageID
          if (!(yield* exists(input.sessionID)))
            return yield* Effect.fail(
              context.error("session_not_found", "Session not found.", { sessionID: input.sessionID }),
            )
          const message = yield* find(input.sessionID, messageID).pipe(Effect.orDie)
          if (!message)
            return yield* Effect.fail(context.error("message_not_found", "Message not found.", { messageID }))
          if (message.type !== "user" && message.type !== "assistant")
            return yield* Effect.fail(
              context.error("unsupported_message", "Only user and assistant messages can be pinned.", {
                messageID,
                type: message.type,
              }),
            )
          // The copy never changes, so one taken now would keep only the part already written.
          if (message.type === "assistant" && message.time.completed === undefined)
            return yield* Effect.fail(
              context.error("unsupported_message", "The assistant is still writing this message.", {
                messageID,
                type: message.type,
              }),
            )
          if (!messageText(message))
            return yield* Effect.fail(context.error("empty_message", "The message has no text to pin.", { messageID }))
          const { before, result } = yield* ctx.storage.update(docKey(input.sessionID), (current) => {
            const doc = current === undefined ? empty : decode(current)
            const result = pinMessage(doc, message, Date.now())
            return [encode(result.ok ? result.doc : doc), { before: doc, result }]
          })
          if (!result.ok)
            return yield* Effect.fail(
              context.error(
                "limit_exceeded",
                `Pinned message limit exceeded: ${result.failure.limit}.`,
                result.failure,
              ),
            )
          if (result.doc.revision !== before.revision) yield* announce(input.sessionID, result.doc, input.client)
          return {
            revision: result.doc.revision,
            pin: publicPin(result.pin),
            pins: result.doc.pins.map(publicPin),
          }
        }),
      unpin: (input) =>
        remove(input.sessionID, new Set([input.messageID]), input.client).pipe(
          Effect.map((doc) => ({ revision: doc.revision, pins: doc.pins.map(publicPin) })),
        ),
    })
    .pipe(Effect.orDie)

  // Only the agent's own requests: a summary request that saw the restored copies would summarize them again each time.
  yield* ctx.session.hook("context", (event) =>
    read(event.sessionID).pipe(
      Effect.map((doc) => restorePins(event.messages, doc.pins)),
      Effect.catchCause((cause) => Effect.logWarning("pinned messages were not restored", { cause })),
    ),
  )

  // The fork hook, unlike the `session.forked` event, finishes before the fork can receive its first prompt.
  yield* ctx.session.hook("fork", (event) =>
    Effect.gen(function* () {
      const parentID = (yield* ctx.session.get({ sessionID: event.sessionID })).fork?.sessionID
      if (!parentID) return
      const parent = yield* read(parentID)
      if (parent.pins.length === 0) return
      const copies = yield* Effect.forEach(["user", "assistant"] as const, (role) =>
        copiesOf(event.sessionID, parent.pins, role),
      )
      const pins = forkPins(parent.pins, copies.flat())
      if (pins.length === 0) return
      const doc: Doc = { ...empty, revision: 1, pins }
      yield* ctx.storage.set(docKey(event.sessionID), encode(doc))
      yield* announce(event.sessionID, doc)
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("pinned messages were not copied to the fork", { cause }))),
  )

  yield* ctx.event.subscribe({ types: ["session.revert.committed", "session.archived", "session.deleted"] }).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        const sessionID = event.data.sessionID
        if (event.type !== "session.revert.committed") return yield* ctx.storage.remove(docKey(sessionID))
        const kept = yield* Effect.forEach((yield* read(sessionID)).pins, (pin) =>
          find(sessionID, pin.messageID).pipe(Effect.map((message) => ({ id: pin.messageID, gone: !message }))),
        )
        yield* remove(sessionID, new Set(kept.flatMap((pin) => (pin.gone ? [pin.id] : []))))
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("pinned message cleanup failed", { cause }))),
    ),
    Effect.catchCause((cause) => Effect.logWarning("pinned message cleanup subscription failed", { cause })),
    Effect.forkScoped({ startImmediately: true }),
  )
})

function checkpointEnd(messages: ReadonlyArray<SessionRequestMessage>) {
  const native = messages.findLastIndex((message) => message.content.some((part) => part.type === "compaction"))
  if (native !== -1) return native + 1
  const first = messages[0]
  const summarized =
    first?.role === "user" &&
    first.content.some((part) => part.type === "text" && part.text.startsWith("<conversation-checkpoint>"))
  return summarized ? 1 : 0
}

function isCopy(pin: StoredPin, message: Pinnable) {
  return pin.role === message.type && pin.createdAt === DateTime.toEpochMillis(message.time.created)
}

function sorted(pins: ReadonlyArray<StoredPin>) {
  return pins.toSorted(
    (a, b) => a.createdAt - b.createdAt || (a.messageID < b.messageID ? -1 : a.messageID > b.messageID ? 1 : 0),
  )
}

function preview(text: string) {
  const line = text.replace(/\s+/g, " ")
  const max = PinnedMessages.limits.previewChars
  if (line.length <= max) return line
  // Cutting a surrogate pair in half would leave an invalid character.
  return `${line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
}

function exceeded(limit: keyof typeof PinnedMessages.limits) {
  return { ok: false as const, failure: { limit, max: PinnedMessages.limits[limit] } }
}

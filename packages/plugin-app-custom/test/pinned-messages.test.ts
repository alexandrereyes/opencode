import { expect, test } from "bun:test"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Schema } from "effect"
import { empty, forkPins, messageText, pinMessage, removePins, restorePins, type Doc } from "../src/pinned-messages"
import { PinnedMessages } from "../src/pinned-messages/rpc"

const limits = PinnedMessages.limits
const user = (id: string, text: string, created = 1, extra: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(SessionMessage.User)({ id, type: "user", text, time: { created }, ...extra })
const assistant = (id: string, content: ReadonlyArray<unknown>, created = 1) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    content,
    time: { created, completed: created },
  })
const pinned = (...messages: ReadonlyArray<Parameters<typeof pinMessage>[1]>) =>
  messages.reduce<Doc>((doc, message) => {
    const result = pinMessage(doc, message, 99)
    if (!result.ok) throw new Error(`unexpected limit: ${result.failure.limit}`)
    return result.doc
  }, empty)

test("a pin keeps the written text: attachments only by name, no reasoning and no tools", () => {
  const data = Buffer.from("secret bytes").toString("base64")
  const source = { type: "inline" }
  expect(
    messageText(
      user("msg_a", "  Leia isto  ", 1, {
        files: [
          { data, mime: "application/pdf", name: "nota.pdf", source },
          { data, mime: "image/png", source },
        ],
      }),
    ),
  ).toBe("Leia isto  \n[Anexo: nota.pdf (application/pdf)]\n[Anexo: image/png]")
  expect(
    messageText(
      assistant("msg_b", [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "Primeiro" },
        {
          type: "tool",
          id: "call_1",
          name: "shell",
          state: { status: "completed", input: {}, content: [{ type: "text", text: "tool output" }] },
          time: { created: 1, completed: 1 },
        },
        { type: "text", text: " \n" },
        { type: "text", text: "Segundo" },
      ]),
    ),
  ).toBe("Primeiro\n\nSegundo")
  expect(messageText(assistant("msg_c", [{ type: "reasoning", text: "thinking" }]))).toBe("")
})

test("pins stay in conversation order and repeating a pin or an unpin changes nothing", () => {
  const doc = pinned(user("msg_c", "c", 20), user("msg_b", "b", 10), user("msg_a", "a", 20))
  expect(doc.pins.map((pin) => pin.messageID)).toEqual(["msg_b", "msg_a", "msg_c"])
  expect(doc.revision).toBe(3)
  expect(pinMessage(doc, user("msg_b", "edited", 10), 100)).toMatchObject({ ok: true, doc, pin: { text: "b" } })
  const removed = removePins(doc, new Set(["msg_b"]))
  expect(removed).toMatchObject({ revision: 4, pins: [{ messageID: "msg_a" }, { messageID: "msg_c" }] })
  expect(removePins(removed, new Set(["msg_b"]))).toBe(removed)
})

test("the preview is one short line that never splits a character", () => {
  expect(pinned(user("msg_a", "um\n\n  dois")).pins[0]?.preview).toBe("um dois")
  const preview = pinned(user("msg_a", "x".repeat(limits.previewChars - 2) + "😀😀")).pins[0]?.preview
  expect(preview).toBe("x".repeat(limits.previewChars - 2) + "…")
})

test("each limit accepts its maximum and refuses one more", () => {
  const many = (count: number, size: number) =>
    Array.from({ length: count }, (_, index) => user(`msg_${index}`, "x".repeat(size)))
  const full = pinned(...many(limits.pinsPerSession, 1))
  expect(pinMessage(full, user("msg_more", "x"), 1)).toEqual({
    ok: false,
    failure: { limit: "pinsPerSession", max: limits.pinsPerSession },
  })
  // Already pinned: the limit does not apply.
  expect(pinMessage(full, user("msg_0", "x"), 1).ok).toBe(true)
  expect(pinned(user("msg_a", "x".repeat(limits.maxTextChars))).pins).toHaveLength(1)
  expect(pinMessage(empty, user("msg_a", "x".repeat(limits.maxTextChars + 1)), 1)).toEqual({
    ok: false,
    failure: { limit: "maxTextChars", max: limits.maxTextChars },
  })
  const total = pinned(...many(4, limits.maxTotalChars / 4))
  expect(pinMessage(total, user("msg_more", "x"), 1)).toEqual({
    ok: false,
    failure: { limit: "maxTotalChars", max: limits.maxTotalChars },
  })
})

const said = (id: string, text: string): SessionRequestMessage => ({
  id,
  role: "user",
  content: [{ type: "text", text }],
})
const checkpoint = said("msg_compaction", "<conversation-checkpoint>\nsummary\n</conversation-checkpoint>")
// The provider's brand belongs to `@opencode/ai`, which this package does not depend on.
const native = {
  role: "assistant",
  content: [{ type: "compaction", provider: "openai", encrypted: "opaque" }],
} as unknown as SessionRequestMessage
const later = said("msg_later", "later")
const call: SessionRequestMessage = {
  role: "assistant",
  content: [{ type: "tool-call", id: "call_1", name: "shell", input: {} }],
}
const result: SessionRequestMessage = {
  role: "tool",
  content: [{ type: "tool-result", id: "call_1", name: "shell", result: { type: "text", value: "ok" } }],
}

test.each<{ name: string; history: SessionRequestMessage[]; at: number }>([
  { name: "after a summary", history: [checkpoint, later, call, result], at: 1 },
  { name: "after the last native compaction", history: [later, native, later, native, later], at: 4 },
  { name: "first when there is no checkpoint", history: [call, result, later], at: 0 },
  {
    name: "first when a later user message quotes a checkpoint",
    history: [later, checkpoint],
    at: 0,
  },
])("restored pins go $name", ({ history, at }) => {
  const doc = pinned(
    user("msg_old", "Código XK-1", Date.UTC(2026, 0, 2)),
    assistant("msg_reply", [{ type: "text", text: "Anotado" }], Date.UTC(2026, 0, 3)),
  )
  const messages: SessionRequestMessage[] = [...history]
  restorePins(messages, doc.pins)
  expect(messages.toSpliced(at, 1)).toEqual(history)
  const added = messages[at]
  expect(added?.role).toBe("system")
  const text = added?.content.map((part) => (part.type === "text" ? part.text : "")).join("") ?? ""
  expect(text).toContain('from="User" sent="2026-01-02T00:00:00.000Z">\nCódigo XK-1\n')
  expect(text).toContain('from="Assistant" sent="2026-01-03T00:00:00.000Z">\nAnotado\n')
  expect(text.indexOf("Código XK-1")).toBeLessThan(text.indexOf("Anotado"))
})

test("only pins missing from the history are restored, and none when all are there", () => {
  const doc = pinned(user("msg_old", "old text", 1), user("msg_later", "later text", 2))
  const partial: SessionRequestMessage[] = [checkpoint, later]
  restorePins(partial, doc.pins)
  const text = JSON.stringify(partial[1])
  expect(text).toContain("old text")
  expect(text).not.toContain("later text")
  const whole: SessionRequestMessage[] = [said("msg_old", "old text"), later]
  const before = [...whole]
  restorePins(whole, doc.pins)
  expect(whole).toEqual(before)
})

test("a fork's pins point at its own copies, told apart by role, time and then text", () => {
  const doc = pinned(
    user("msg_a", "a", 1),
    user("msg_b", "b", 1),
    assistant("msg_c", [{ type: "text", text: "c" }], 1),
    user("msg_after", "after the fork", 5),
  )
  const copies = [
    user("msg_f_2", "b", 1),
    user("msg_f_1", "a", 1),
    assistant("msg_f_3", [{ type: "text", text: "c" }], 1),
  ]
  expect(forkPins(doc.pins, copies).map((pin) => [pin.messageID, pin.text])).toEqual([
    ["msg_f_1", "a"],
    ["msg_f_2", "b"],
    ["msg_f_3", "c"],
  ])
})

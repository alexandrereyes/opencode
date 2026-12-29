export * as PinnedMessages from "./rpc.js"

import { Rpc } from "@opencode/plugin/rpc"
import { optional } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Schema } from "effect"

/**
 * Messages the user pinned in a session, shared by every client of one server. A pin keeps a copy of the message's
 * text, which the model receives again once compaction takes the message out of its context.
 * The full contract lives in `docs/pinned-messages.md`.
 */
export const limits = {
  pinsPerSession: 20,
  maxTextChars: 32_000,
  maxTotalChars: 80_000,
  previewChars: 160,
  idLength: 128,
}

const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limits.idLength))

/** What clients see of a pin; the copied text stays on the server. */
export interface Pin extends Schema.Schema.Type<typeof Pin> {}
export const Pin = Schema.Struct({
  messageID: Key,
  role: Schema.Literals(["user", "assistant"]),
  createdAt: Schema.Number,
  pinnedAt: Schema.Number,
  /** The start of the text on one line. */
  preview: Schema.String,
  textChars: Schema.Number,
}).annotate({ identifier: "PinnedMessages.Pin" })

const Target = {
  sessionID: Session.ID,
  messageID: Key,
  /** Opaque ID of the calling client, echoed in `updated` so it can skip its own change. */
  client: optional(Key),
}
const Pins = Schema.Array(Pin)
const standard = Schema.toStandardSchemaV1

export const Definition = Rpc.define({
  id: "custom.pinned-messages",
  methods: {
    list: {
      input: standard(Schema.Struct({ sessionID: Session.ID })),
      output: standard(Schema.Struct({ revision: Schema.Number, pins: Pins })),
    },
    pin: {
      input: standard(Schema.Struct(Target)),
      output: standard(Schema.Struct({ revision: Schema.Number, pin: Pin, pins: Pins })),
      errors: {
        session_not_found: standard(Schema.Struct({ sessionID: Schema.String })),
        message_not_found: standard(Schema.Struct({ messageID: Schema.String })),
        unsupported_message: standard(Schema.Struct({ messageID: Schema.String, type: Schema.String })),
        empty_message: standard(Schema.Struct({ messageID: Schema.String })),
        limit_exceeded: standard(Schema.Struct({ limit: Schema.String, max: Schema.Number })),
      },
    },
    unpin: {
      input: standard(Schema.Struct(Target)),
      output: standard(Schema.Struct({ revision: Schema.Number, pins: Pins })),
    },
  },
  events: {
    updated: {
      schema: standard(
        Schema.Struct({ sessionID: Session.ID, revision: Schema.Number, pins: Pins, client: optional(Key) }),
      ),
    },
  },
})

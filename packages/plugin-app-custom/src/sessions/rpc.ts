export * as Sessions from "./rpc.js"

import { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"

/** A session tool called from another server (`docs/session-peers.md`). */
export interface Call extends Schema.Schema.Type<typeof Call> {}
export const Call = Schema.Struct({
  tool: Schema.String,
  input: Schema.Json,
  /** Metadata of the messages the tool sends: the session, on the calling server, that asked. */
  origin: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
})

/** A refusal is an answer, not a transport failure: the calling agent reads its message. */
export const Result = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), output: Schema.Json }),
  Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])

export const Definition = Rpc.define({
  id: "custom.sessions",
  methods: {
    call: {
      input: Schema.toStandardSchemaV1(Call),
      output: Schema.toStandardSchemaV1(Result),
    },
  },
  events: {},
})

export * as Visual from "./rpc.js"

import { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"

export interface GetInput extends Schema.Schema.Type<typeof GetInput> {}
export const GetInput = Schema.Struct({
  id: Schema.String,
}).annotate({ identifier: "Visual.GetInput" })

export interface Document extends Schema.Schema.Type<typeof Document> {}
export const Document = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  height: Schema.Int,
  html: Schema.String,
  createdAt: Schema.Number,
}).annotate({ identifier: "Visual.Document" })

export interface NotFound extends Schema.Schema.Type<typeof NotFound> {}
export const NotFound = Schema.Struct({
  id: Schema.String,
}).annotate({ identifier: "Visual.NotFound" })

export const Definition = Rpc.define({
  id: "custom.visual",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(GetInput),
      output: Schema.toStandardSchemaV1(Document),
      errors: {
        not_found: Schema.toStandardSchemaV1(NotFound),
      },
    },
  },
  events: {},
})

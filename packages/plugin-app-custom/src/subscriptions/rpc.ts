export * as Subscriptions from "./rpc.js"

import { Rpc } from "@opencode/plugin/rpc"
import { Schema } from "effect"

export interface BankedResets extends Schema.Schema.Type<typeof BankedResets> {}
export const BankedResets = Schema.Struct({
  available: Schema.Number,
  earliestExpiresAt: Schema.NullOr(Schema.String),
  latestExpiresAt: Schema.NullOr(Schema.String),
  nonExpiring: Schema.Number,
}).annotate({ identifier: "Subscriptions.BankedResets" })

// Anthropic's weekly limit for Fable: a share of the weekly quota, with banked resets of its own. A Fable reset
// clears this limit and returns to the weekly quota only what Fable used (`weeklyGiveBack`).
export interface Fable extends Schema.Schema.Type<typeof Fable> {}
export const Fable = Schema.Struct({
  // Null when the account holds Fable resets but the proxy has not reported the limit itself.
  remaining: Schema.NullOr(Schema.Number),
  resetAt: Schema.NullOr(Schema.String),
  weeklyShare: Schema.NullOr(Schema.Number),
  weeklyGiveBack: Schema.NullOr(Schema.Number),
  bankedResets: Schema.NullOr(BankedResets),
}).annotate({ identifier: "Subscriptions.Fable" })

export interface Account extends Schema.Schema.Type<typeof Account> {}
export const Account = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  enabled: Schema.Boolean,
  plan: Schema.NullOr(Schema.String),
  // Official display name when supplied by the CLI; the stable plan key still groups the quota.
  planName: Schema.optional(Schema.NullOr(Schema.String)),
  authenticated: Schema.Boolean,
  cooldownSeconds: Schema.Number,
  // Resets of the weekly quota only; Fable resets are in `fable.bankedResets`.
  bankedResets: Schema.NullOr(BankedResets),
  fable: Schema.NullOr(Fable),
  fiveHourRemaining: Schema.NullOr(Schema.Number),
  fiveHourResetAt: Schema.NullOr(Schema.String),
  remaining: Schema.NullOr(Schema.Number),
  resetAt: Schema.NullOr(Schema.String),
  observedAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
  hasCapacity: Schema.NullOr(Schema.Boolean),
  credits: Schema.NullOr(Schema.Number),
  // Why an unauthenticated account is out, when it is not a plain login: `suspended`, `verification` or `ineligible`
  // (Google). Omitted otherwise; older apps ignore it and read `authenticated: false`.
  state: Schema.optional(Schema.String),
  // The provider's reason for `ineligible`, such as Google's `RESTRICTED_AGE`.
  stateReason: Schema.optional(Schema.String),
}).annotate({ identifier: "Subscriptions.Account" })

export interface Automation extends Schema.Schema.Type<typeof Automation> {}
export const Automation = Schema.Struct({ enabled: Schema.Boolean }).annotate({
  identifier: "Subscriptions.Automation",
})

export interface Pool extends Schema.Schema.Type<typeof Pool> {}
export const Pool = Schema.Struct({
  // `disabled` means the proxy does not expose this pool, so clients hide it instead of reporting a failure.
  status: Schema.Literals(["ok", "unavailable", "disabled"]),
  accounts: Schema.Array(Account),
  automation: Schema.NullOr(Automation),
}).annotate({ identifier: "Subscriptions.Pool" })

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  status: Schema.Literals(["ok", "unconfigured", "unavailable"]),
  accounts: Schema.Array(Account),
  automation: Schema.NullOr(Automation),
  anthropic: Pool,
  // Gemini through a Google AI subscription: no banked resets, automation or Fable. Older apps ignore it.
  google: Pool,
}).annotate({ identifier: "Subscriptions.Info" })

export interface ResetResult extends Schema.Schema.Type<typeof ResetResult> {}
export const ResetResult = Schema.Struct({ code: Schema.String, windowsReset: Schema.Number }).annotate({
  identifier: "Subscriptions.ResetResult",
})

export const Definition = Rpc.define({
  id: "custom.subscriptions",
  methods: {
    list: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Info),
    },
    setAutomation: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ provider: Schema.Literals(["codex", "anthropic"]), enabled: Schema.Boolean }),
      ),
      output: Schema.toStandardSchemaV1(Automation),
      errors: { update_failed: Schema.toStandardSchemaV1(Schema.Struct({})) },
    },
    consumeReset: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          provider: Schema.Literals(["codex", "anthropic"]),
          accountId: Schema.String,
          // Omitted means `weekly`, so a client that predates Fable never spends a Fable reset.
          kind: Schema.optional(Schema.Literals(["weekly", "fable"])),
        }),
      ),
      output: Schema.toStandardSchemaV1(ResetResult),
      errors: {
        no_credit: Schema.toStandardSchemaV1(Schema.Struct({})),
        busy: Schema.toStandardSchemaV1(Schema.Struct({})),
        consume_failed: Schema.toStandardSchemaV1(Schema.Struct({})),
      },
    },
  },
  events: {},
})

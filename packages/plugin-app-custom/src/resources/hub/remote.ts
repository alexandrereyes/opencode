import { Option, Schema } from "effect"
import { hubPassword, linkSettings } from "../../live-activity/link.js"
import { Resources } from "../rpc.js"

/**
 * The hub's control of a device, for a server that shows its own machine's devices without going through it
 * (`docs/resources.md`, "Direct path"): the hub stays the only one that gives and ends Alexandre's control.
 */
export interface RemoteControl {
  /** Keeps his control going; when it started, or nothing if the hub says he has none. Rejects when it cannot tell. */
  readonly renew: (id: string) => Promise<number | undefined>
  /** When the control he has now started, without keeping it going. */
  readonly since: (id: string) => Promise<number | undefined>
}

export const directSettings = {
  /** Control here ends this much before the hub's would, which counts from when the hub got the question. */
  marginMs: 10_000,
  /** While it is used, the hub's control is renewed this often. */
  renewMs: 20_000,
  /** How often the hub is asked whether it ended. */
  checkMs: 3_000,
}

const timeoutMs = 5_000
const Answer = Schema.Struct({ output: Schema.Struct({ control: Schema.optional(Resources.Control) }) })
const Renewed = Schema.Struct({ output: Schema.Struct({ resource: Answer.fields.output }) })

/** The hub this server already sends its summary to, with the same address and password; none without one. */
export function remoteControl(): RemoteControl | undefined {
  if (!linkSettings().target) return undefined
  const ask = async <A>(method: string, input: object, schema: Schema.Codec<A, unknown>) => {
    const password = await hubPassword()
    const response = await fetch(`${linkSettings().target}/api/rpc/custom.resources/${method}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const answer = Option.getOrUndefined(Schema.decodeUnknownOption(schema)(await response.json()))
    if (!response.ok || !answer)
      throw new Error(`The hub did not say who controls the device (HTTP ${response.status})`)
    return answer
  }
  return {
    renew: async (id) => (await ask("control", { id, action: "renew" }, Renewed)).output.resource.control?.since,
    since: async (id) => (await ask("get", { id }, Answer)).output.control?.since,
  }
}

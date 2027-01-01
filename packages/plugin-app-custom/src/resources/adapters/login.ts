import { Schema } from "effect"
import type { LoginField } from "../protocol.js"
import { callTool, jsonOf } from "./browse-relay.js"
import { pageScript } from "./login-page.js"

/** Logins on a browse tab (`docs/browse-handoff-remoto.md`, Login): what the page asks for. */

export const loginSettings = {
  /** iframes inside iframes followed to the focused field. */
  frames: 3,
}

const fieldNames = ["username", "password", "code"] as const

const Login = Schema.Struct({
  fields: Schema.Array(Schema.Literals(fieldNames)),
  paths: Schema.Record(Schema.String, Schema.String),
  /** The code goes in several one-character fields: typed from the first on, the page moves along. */
  boxes: Schema.Boolean,
})

/** What `pageScript` answers for one document. */
export const PageFields = Schema.Struct({
  origin: Schema.String,
  focus: Schema.Unknown,
  inner: Schema.optional(Schema.String),
  login: Schema.optional(Login),
})
export type PageFields = typeof PageFields.Type

/** The login of the document `frame` (the page itself when absent). Selectors stay in the server. */
export interface Found {
  readonly origin: string
  readonly frame?: string
  readonly fields: readonly LoginField[]
  readonly paths: Readonly<Record<string, string>>
  readonly boxes: boolean
}

const inFrame = (frame: string | undefined, selector: string) => (frame ? `${frame} >> frame >> ${selector}` : selector)

/** Runs `expression` in the document `frame`, in browse's isolated world. */
export const evaluate = (tab: number, expression: string, frame?: string) =>
  callTool(
    "eval",
    { tab, expression, world: "isolated", timeout: 3_000, ...(frame ? { frame } : {}) },
    { timeoutMs: 5_000 },
  )

const read = (tab: number, frame: string | undefined) =>
  evaluate(tab, pageScript(), frame).then((output) => jsonOf(output, PageFields))

/**
 * Follows `page`'s focus into the iframes it is in, so the field and the login are the ones of the document that has
 * them. An iframe that cannot be read leaves the plain keyboard.
 */
export async function follow(
  tab: number,
  page: PageFields,
): Promise<{ focus: unknown; origin: string; frame?: string; login?: Found }> {
  const inner = async (
    current: PageFields,
    frame: string | undefined,
    depth: number,
  ): Promise<{ page: PageFields; frame?: string }> => {
    if (!current.inner || depth >= loginSettings.frames) return { page: current, ...(frame ? { frame } : {}) }
    const next = inFrame(frame, current.inner)
    const found = await read(tab, next).catch(() => undefined)
    return found ? inner(found, next, depth + 1) : { page: current, ...(frame ? { frame } : {}) }
  }
  const found = await inner(page, undefined, 0)
  return {
    focus: found.page.focus,
    origin: found.page.origin,
    ...(found.frame ? { frame: found.frame } : {}),
    ...(found.page.login ? { login: located(found.page, found.page.login, found.frame) } : {}),
  }
}

const located = (page: PageFields, login: typeof Login.Type, frame: string | undefined): Found => ({
  ...login,
  origin: page.origin,
  ...(frame ? { frame } : {}),
})

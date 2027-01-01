import { Schema } from "effect"
import type { Input, LoginField, LoginResult } from "../protocol.js"
import { callTool, jsonOf, textOf } from "./browse-relay.js"
import { confirmScript, markScript, pageScript, sweepScript } from "./login-page.js"

/**
 * Logins on a browse tab (`docs/browse-handoff-remoto.md`, Login): what the page asks for, typing what Alexandre
 * confirmed in the app into exactly those fields, and emptying the secrets left there once he gives the tab back.
 * Values go to browse's `fill` and nowhere else: no function here returns, logs or throws one.
 */

export const loginSettings = {
  /** browse types like a person: a long user name and password take a few seconds. */
  fillMs: 40_000,
  /** A click or Enter this recent may be a login on its way: its page gets `settleMs` to change before it is emptied. */
  sentMs: 4_000,
  settleMs: 5_000,
  pollMs: 300,
  /** Readings of a page that is being replaced fail: this many in a row mean it is gone. */
  attempts: 4,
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

const read = (tab: number, frame: string | undefined, sticky = false) =>
  evaluate(tab, pageScript(sticky), frame).then((output) => jsonOf(output, PageFields))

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

/**
 * Types a confirmed login. `changed`, with nothing typed, unless the document still asks for every field given, on the
 * origin Alexandre saw. Each field is then held by a browse ref, which a new page invalidates, and compared again with
 * the one found, so the value cannot land anywhere else.
 */
export async function fillLogin(
  tab: number,
  event: Extract<Input, { type: "login" }>,
  known: Found | undefined,
): Promise<LoginResult> {
  const values = fieldNames.flatMap((field) => {
    const value = event[field]
    return value ? [{ field, value }] : []
  })
  if (!known || values.length === 0) return "changed"
  const page = await retry(() => read(tab, known.frame, true))
  if (!page) return "failed"
  const login = page.login && located(page, page.login, known.frame)
  if (!login || login.origin !== event.origin || values.some((item) => !login.fields.includes(item.field)))
    return "changed"
  const targets = await values
    .reduce<Promise<{ ref: string; value: string; field: LoginField }[] | undefined>>(async (previous, item) => {
      const before = await previous
      const ref = before && (await refOf(tab, inFrame(login.frame, login.paths[item.field] ?? "")))
      if (!ref) return undefined
      const same = await callTool(
        "eval",
        { tab, ref, expression: confirmScript, arg: { field: item.field, origin: event.origin }, timeout: 3_000 },
        { timeoutMs: 5_000 },
      ).then((output) => jsonOf(output, Schema.Boolean))
      return same ? [...before, { ref, ...item }] : undefined
    }, Promise.resolve([]))
    .catch(() => undefined)
  if (!targets) return "changed"
  const spread = login.boxes ? targets.filter((item) => item.field === "code") : []
  const whole = targets.filter((item) => !spread.includes(item))
  // What browse answers names the values it typed, its errors may too: neither goes further.
  const typed = async () => {
    if (whole.length > 0)
      await callTool(
        "fill",
        { tab, fields: whole.map(({ ref, value }) => ({ ref, value })) },
        { timeoutMs: loginSettings.fillMs },
      )
    for (const { ref, value } of spread)
      await callTool("type", { tab, ref, text: value }, { timeoutMs: loginSettings.fillMs })
  }
  return typed().then(
    () => "filled" as const,
    () => "failed" as const,
  )
}

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, loginSettings.pollMs))

const retry = async <A>(work: () => Promise<A>, attempt = 1): Promise<A | undefined> =>
  work().catch(async () => {
    if (attempt >= loginSettings.attempts) return undefined
    await pause()
    return retry(work, attempt + 1)
  })

/** browse's ref for the one element at `selector`. */
const refOf = (tab: number, selector: string) =>
  callTool("snapshot", { tab, within: selector }, { timeoutMs: 10_000 }).then(
    (output) => /\[ref=([\w-]+)\]/.exec(textOf(output))?.[1],
  )

/** Marks the focused password field, which Alexandre types in with the keyboard, to be emptied too. */
export const markFocused = (tab: number, frame: string | undefined) =>
  evaluate(tab, markScript, frame).then((output) => jsonOf(output, Schema.Boolean) === true)

/**
 * Empties the secrets left in `frames` of the tab. A login sent a moment ago (`sentAt`) keeps them until its page
 * changes, or for `settleMs`. Stops as soon as `stop()` holds. A page that is gone has nothing left.
 */
export async function sweep(
  tab: number,
  frames: readonly (string | undefined)[],
  options: { readonly sentAt: number; readonly stop: () => boolean },
) {
  const left = (clear: boolean) =>
    Promise.all(
      frames.map((frame) =>
        retry(() => evaluate(tab, sweepScript(clear), frame).then((output) => jsonOf(output, Schema.Number) ?? 0)),
      ),
    ).then((counts) => counts.some((count) => count !== undefined && count > 0))
  const until = Date.now() - options.sentAt < loginSettings.sentMs ? Date.now() + loginSettings.settleMs : Date.now()
  while (!options.stop()) {
    if (Date.now() >= until) return void (await left(true))
    if (!(await left(false))) return
    await pause()
  }
}

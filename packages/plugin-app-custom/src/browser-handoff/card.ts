/**
 * The card a waiting handoff shows in its tab, and how its Continue is read (`docs/browser-handoff.md`, "The plugin's
 * own handoff"). The plugin draws it through browse's `eval` in browse's isolated world, which the page's own scripts
 * cannot see: the card lives in a closed shadow root, its state in that world's globals, and only a trusted click (a
 * person's, or browse's `click`, which the relay dispatches as real input) counts. A navigation takes the card away
 * with the page; the next poll draws it again.
 */
import { Schema } from "effect"
import {
  callTool,
  extensionConnected,
  jsonOf,
  RelayError,
  type Env,
  type TabRef,
} from "../resources/adapters/browse-relay.js"

/** The isolated-world global that holds the card's state. */
const key = "__opencodeHandoffCard"

/**
 * Draws the card of handoff `id` unless it is there, and answers whether its Continue was clicked. A card left by
 * another handoff on the tab is replaced. Styles are set through the CSSOM only, which a page's CSP does not reach.
 */
export function cardScript(id: string, message: string) {
  return `(() => {
  const id = ${JSON.stringify(id)}
  let state = globalThis[${JSON.stringify(key)}]
  if (!state || state.id !== id) {
    if (state && state.host) state.host.remove()
    state = globalThis[${JSON.stringify(key)}] = { id, clicked: false, top: false }
  }
  if (state.clicked || (state.host && state.host.isConnected)) return state.clicked
  const make = (tag, css, text) => {
    const element = document.createElement(tag)
    element.style.cssText = css
    if (text !== undefined) element.textContent = text
    return element
  }
  const place = () => (state.top ? "16px 16px auto auto" : "auto 16px 16px auto")
  const host = make("div", "all:initial;position:fixed;inset:" + place() + ";margin:0;padding:0;border:0;background:transparent;overflow:visible;z-index:2147483647")
  const shadow = host.attachShadow({ mode: "closed" })
  const card = make("div", "box-sizing:border-box;width:min(380px,calc(100vw - 32px));padding:16px;border-radius:14px;background:#17181c;color:#f4f4f5;font:15px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.14)")
  const text = make("div", "margin:0 0 14px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto", ${JSON.stringify(message)})
  const row = make("div", "display:flex;gap:8px;justify-content:flex-end;align-items:center")
  const button = "appearance:none;border:0;border-radius:10px;font:600 15px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;cursor:pointer;"
  const move = make("button", button + "padding:12px 14px;background:rgba(255,255,255,.12);color:#f4f4f5", "\\u2195")
  move.title = "Mover"
  move.addEventListener("click", (event) => {
    if (!event.isTrusted) return
    state.top = !state.top
    host.style.inset = place()
  })
  const go = make("button", button + "padding:12px 22px;background:#f4f4f5;color:#17181c", "Continue")
  go.addEventListener("click", (event) => {
    if (!event.isTrusted) return
    state.clicked = true
    host.remove()
  })
  row.append(move, go)
  card.append(text, row)
  shadow.append(card)
  document.documentElement.append(host)
  // The top layer keeps the card above the page's own dialogs.
  try {
    host.popover = "manual"
    host.showPopover()
  } catch {}
  state.host = host
  return false
})()`
}

/** Takes handoff `id`'s card and state off the page. */
export function clearScript(id: string) {
  return `(() => {
  const state = globalThis[${JSON.stringify(key)}]
  if (!state || state.id !== ${JSON.stringify(id)}) return false
  if (state.host) state.host.remove()
  delete globalThis[${JSON.stringify(key)}]
  return true
})()`
}

/**
 * What one look at the handoff's tab says: `continued` (Continue was clicked), `waiting`, `closed` (the tab went away)
 * or `unreachable` (the relay, the browser or the page did not answer: the wait goes on).
 */
export type Look = "continued" | "waiting" | "closed" | "unreachable"

/** The tab a handoff waits in, as the wait reaches it: browse's relay in production. */
export interface HandoffPage {
  /** browse's integer for the tab a call names; fails with what the agent should read when it is not open. */
  readonly resolve: (tab: TabRef) => Promise<{ readonly tab: number; readonly id?: string }>
  readonly look: (tab: number, id: string, message: string, signal?: AbortSignal) => Promise<Look>
  readonly clear: (tab: number, id: string) => Promise<void>
}

const Listed = Schema.Struct({
  tabs: Schema.Array(Schema.Struct({ tab: Schema.Int, id: Schema.optional(Schema.String) })),
})

/** `HandoffPage` over browse's relay (0.1.5 to 0.3.0: `tabs`, and `eval` in the isolated world). */
export function relayPage(env?: Env): HandoffPage {
  const options = env ? { env } : {}
  const list = async (signal?: AbortSignal) =>
    jsonOf(await callTool("tabs", { action: "list" }, { ...options, signal, timeoutMs: 5_000 }), Listed)?.tabs
  const evaluate = (tab: number, expression: string, signal?: AbortSignal) =>
    callTool("eval", { tab, expression, world: "isolated", timeout: 3_000 }, { ...options, signal, timeoutMs: 5_000 })
  return {
    resolve: async (ref) => {
      const tabs = await list()
      if (!tabs) throw new Error("browse tabs: unexpected answer from the relay.")
      const found = tabs.find((item) => (typeof ref === "number" ? item.tab === ref : item.id === ref))
      if (!found)
        throw new Error(
          `Tab ${JSON.stringify(ref)} is not open. Open one with navigate (without tab), or list the tabs you can use with tabs.`,
        )
      return { tab: found.tab, ...(found.id === undefined ? {} : { id: found.id }) }
    },
    look: async (tab, id, message, signal) => {
      const clicked = await evaluate(tab, cardScript(id, message), signal).then(
        (output) => jsonOf(output, Schema.Boolean),
        (error: unknown) => error,
      )
      if (clicked === true) return "continued"
      if (clicked === false) return "waiting"
      // The page did not answer (loading, an internal page) or the tab is gone: only a list from a connected browser
      // says which.
      if (!(clicked instanceof RelayError) || clicked.reason !== "tool") return "unreachable"
      const tabs = await list(signal).catch(() => undefined)
      if (!tabs || tabs.some((item) => item.tab === tab)) return "unreachable"
      if (tabs.length === 0 && !(await extensionConnected(env))) return "unreachable"
      return "closed"
    },
    clear: async (tab, id) => {
      await evaluate(tab, clearScript(id)).catch(() => undefined)
    },
  }
}

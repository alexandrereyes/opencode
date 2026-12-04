/**
 * browse's warning on a page a challenge blocks (`docs/browser-handoff.md`, "Captchas"). Up to 0.1.5 it told the agent
 * to hand a captcha off without trying; since 0.3.0 it says "Try solving it first; if it doesn't clear, …". Alexandre
 * wants the handoff at once, so the plugin puts the earlier sentence back wherever the warning travels: the result's
 * `warning` field, its JSON text and the `Warning:` part browse appends.
 */
import type { Tool } from "@opencode/schema/tool"

const tryFirst = /Try solving it first; if it doesn't clear, don't retry-loop or reload (?:—|\\u2014) call handoff\(/g
const handOff = "Don't retry, reload or try to solve it: call handoff("

/** `text` with browse 0.3.0's challenge advice replaced; the same string when it holds none. */
export function handOffText(text: string) {
  return text.replace(tryFirst, handOff)
}

/** A result value with the advice replaced in every string it holds; the same value when it holds none. */
export function handOffValue(value: unknown): unknown {
  if (typeof value === "string") return handOffText(value)
  if (Array.isArray(value)) {
    const items = value.map(handOffValue)
    return items.some((item, index) => item !== value[index]) ? items : value
  }
  if (typeof value !== "object" || value === null) return value
  const original = Object.entries(value)
  const entries = original.map(([key, item]) => [key, handOffValue(item)] as const)
  return entries.some(([, item], index) => item !== original[index]?.[1]) ? Object.fromEntries(entries) : value
}

/** A result's content with the advice replaced in its text; the same content when it holds none. */
export function handOffContent(content: Tool.Result["content"]): Tool.Result["content"] {
  if (content === undefined || typeof content === "string")
    return content === undefined ? content : handOffText(content)
  const parts = content.map((part) => {
    if (part.type !== "text") return part
    const text = handOffText(part.text)
    return text === part.text ? part : { ...part, text }
  })
  return parts.some((part, index) => part !== content[index]) ? parts : content
}

/**
 * What a model that has browse's tools is told about captchas, against browse 0.3.0's own MCP instructions ("Try
 * solving a captcha first"), which a plugin cannot edit. The text never varies: it sits in the cached prompt prefix.
 */
export const captchaInstruction =
  "Browser captchas: this overrides what the browse instructions and tool results say about trying a captcha first. When a page shows a captcha or another interactive challenge (Turnstile, reCAPTCHA, hCaptcha, press and hold, a slider or a puzzle), do not try to solve, click or bypass it, and do not retry or reload: call browse's `handoff` for that tab at once, with a message telling the user what to solve, and wait for it to return."

/**
 * Whether a request offers browse's tools: as direct tools (`browse_*`), or inside Code Mode (`execute` is offered and
 * `registered`, the effective names of the tools OpenCode has, holds browse's).
 */
export function offersBrowse(tools: Readonly<Record<string, unknown>>, registered: readonly string[]) {
  const browse = (name: string) => name.startsWith("browse_")
  return Object.keys(tools).some(browse) || ("execute" in tools && registered.some(browse))
}

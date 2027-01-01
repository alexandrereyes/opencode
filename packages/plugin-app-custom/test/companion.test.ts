import { expect, test } from "bun:test"
import type { ServerWebSocket } from "bun"
import { belongs, mayAttach, requestOrigin, touchMs } from "../extension/policy.js"
import manifest from "../extension/manifest.json" with { type: "json" }
import { companionID, makeCompanion, type CompanionData, type PasskeyRequest } from "../src/resources/companion"

/**
 * The passkey companion (`docs/browse-handoff-remoto.md`, Passkeys): the extension's decisions, and the server's side.
 * `script/browse-passkey-check.ts` runs both in a real Chromium.
 */

test("the server lets in the extension its manifest makes", () => {
  const digest = new Bun.CryptoHasher("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32)
  const id = [...digest].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("")
  expect(companionID).toBe(id)
})

const lease = { tab: 1, until: 1_000, touchedAt: 0 }
test.each([
  ["nobody at this Chrome", lease, false, "active", 999, true],
  ["someone at this Chrome", lease, true, "active", 999, false],
  ["its window in front, nobody at the Mac", lease, true, "idle", 999, true],
  ["its window in front, the Mac locked", lease, true, "locked", 999, true],
  ["a lease nobody renewed", lease, false, "locked", 1_000, false],
  ["paused by another tab's request or an approval", { ...lease, paused: true }, false, "locked", 0, false],
  ["nothing controlled", undefined, false, "locked", 0, false],
] as const)("the proxy: %s", (_, held, focused, idle, now, on) => {
  expect(mayAttach(held, [{ focused: false }, { focused }], idle, now)).toBe(on)
})

const frames = ["https://loja.example/entrar?x=1", "https://login.banco.example/embed", "about:blank"]
const tabs = [
  { id: 1, url: "https://loja.example/entrar?x=1" },
  { id: 2, url: "https://mail.example/" },
  { id: 3, url: "https://login.banco.example/" },
]
test.each([
  ["the page's", "https://loja.example", touchMs * 9, true],
  ["another tab's", "https://mail.example", 0, false],
  ["a site's like the page's", "https://loja.example.falso.example", 0, false],
  ["an iframe's, open elsewhere, after a touch", "https://login.banco.example", touchMs - 1, true],
  ["an iframe's, open elsewhere, without one", "https://login.banco.example", touchMs, false],
  ["nobody's", undefined, 0, false],
])("a request: %s", (_, origin, now, ours) => {
  const details = JSON.stringify(origin ? { extensions: { remoteDesktopClientOverride: { origin } } } : {})
  expect(belongs(requestOrigin(details), lease, frames, tabs, now)).toBe(ours)
})

test("the extension hears of the tab touched last; a request lasts until it is answered, ends, or control does", () => {
  const companion = makeCompanion()
  const sent: Record<string, unknown>[] = []
  // Only what the companion uses of a socket.
  const socket = {
    send: (text: string) => void sent.push(JSON.parse(text)),
  } as unknown as ServerWebSocket<CompanionData>
  const shown: Record<string, PasskeyRequest | undefined> = {}
  const hold = (resource: string, tab: number) =>
    companion.hold(resource, tab, (request) => void (shown[resource] = request))
  const ask = (id: string, tab: number) =>
    companion.message(JSON.stringify({ type: "asked", id, tab, origin: "https://loja.example", kind: "get" }))
  companion.open(socket)
  expect(sent).toEqual([])
  hold("a", 1)
  expect(sent.at(-1)).toMatchObject({ type: "lease", tab: 1 })

  ask("1", 1)
  expect(shown.a).toEqual({ id: "1", origin: "https://loja.example", kind: "get" })
  // Not for another resource, nor a request already over.
  expect(companion.answer("b", "1", "decline")).toBe(false)
  expect(companion.answer("a", "0", "decline")).toBe(false)
  expect(companion.answer("a", "1", "decline")).toBe(true)
  expect(sent.at(-1)).toEqual({ type: "decline", id: "1" })
  expect(shown.a).toBeUndefined()
  // A request of a tab that is no longer the controlled one.
  hold("a", 2)
  ask("2", 1)
  expect(shown.a).toBeUndefined()
  ask("3", 2)
  companion.message(JSON.stringify({ type: "ended", id: "3" }))
  expect(shown.a).toBeUndefined()
  ask("4", 2)
  expect(shown.a?.id).toBe("4")
  companion.close(socket)
  expect(shown.a).toBeUndefined()

  companion.open(socket)
  ask("5", 2)
  companion.drop("a")
  expect(shown.a).toBeUndefined()
  expect(sent.at(-1)).toEqual({ type: "release" })
})

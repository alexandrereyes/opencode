/**
 * When the companion may stand between Chrome and a site's passkey request, and whose request it is. Chrome's proxy
 * covers the whole profile, names no tab, and never gives a request back to Chrome, so every doubt here means "not ours".
 */

/** A remote tap this recent (ms) explains a request from a site that other tabs have open too. */
export const touchMs = 15_000

/**
 * Whether the proxy may be on: a tab is controlled from MyAgents, the server said so recently, and nobody is using this
 * Chrome at the Mac (no focused window, or nobody at the keyboard).
 * @param {{ until: number, paused?: boolean } | undefined} lease
 * @param {{ focused: boolean }[]} windows
 * @param {"active" | "idle" | "locked"} idle
 * @param {number} now
 */
export function mayAttach(lease, windows, idle, now) {
  if (!lease || lease.paused || now >= lease.until) return false
  return idle !== "active" || !windows.some((window) => window.focused)
}

/** The origin of a URL, or undefined for one without a site. @param {string | undefined} url */
export function originOf(url) {
  if (!url) return undefined
  const origin = URL.parse(url)?.origin
  return origin === "null" ? undefined : origin
}

/**
 * The origin a request came from, as Chrome writes it for a remote desktop client.
 * @param {string} details the request's `requestDetailsJson`
 */
export function requestOrigin(details) {
  try {
    const origin = JSON.parse(details)?.extensions?.remoteDesktopClientOverride?.origin
    return typeof origin === "string" ? originOf(origin) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a request is the controlled tab's: its site is open there (the page or one of its frames) and, if another tab
 * has it open too, MyAgents touched the tab a moment ago.
 * @param {string | undefined} origin
 * @param {{ tab: number, touchedAt: number }} lease
 * @param {string[]} frames the controlled tab's frames' URLs
 * @param {{ id?: number, url?: string }[]} tabs every tab of the profile
 * @param {number} now
 */
export function belongs(origin, lease, frames, tabs, now) {
  if (!origin || !frames.some((url) => originOf(url) === origin)) return false
  const elsewhere = tabs.some((tab) => tab.id !== lease.tab && originOf(tab.url) === origin)
  return !elsewhere || now - lease.touchedAt < touchMs
}

import { Schema } from "effect"
import type { Input, LoginField } from "../protocol.js"
import type { Resources } from "../rpc.js"
import {
  callTool,
  extensionConnected,
  imageOf,
  jsonOf,
  relayEndpoint,
  RelayError,
  tabNumber,
  type BrowseTab,
} from "./browse-relay.js"
import { evaluate, fillLogin, follow, markFocused, PageFields, sweep, type Found } from "./login.js"
import { pageScript } from "./login-page.js"
import type { Companion, PasskeyRequest } from "../companion.js"
import type { Adapter, Entry, Image, Probe, StreamSink } from "./types.js"

/**
 * The adapter of browse resources (`docs/browse-handoff-remoto.md`, rev. 2026-11-22): an OpenCode session's tabs in
 * Alexandre's own Chrome, reached through browse 0.1.5's relay. browse gives clients no CDP, so everything goes through
 * its tools, the same the agent calls: `tabs` for liveness and the tab list, `screenshot` for frames (polled: there is
 * no screencast), `click`, `drag`, `scroll`, `press`, `type` and `navigate` for input, and `eval` in browse's isolated
 * world for the address, the history and the focused field. browse lists every agent's tabs to every caller, so a
 * resource shows only the tabs it holds (`Entry.tabs`, `heldTabs`).
 */

export const browseSettings = {
  /**
   * Between the starts of two captures: while an input runs and for `activeForMs` after it, while Alexandre controls
   * the tab without touching it, while he only watches, on economy.
   */
  activeMs: 100,
  activeForMs: 2_000,
  controlledMs: 250,
  watchingMs: 1_000,
  economyMs: 2_000,
  quality: 70,
  economyQuality: 50,
  /** The address, history, focus and tab list are read again at most this often while streaming (and after input). */
  stateMs: 2_000,
  /** CSS pixels a finger may move before a touch scrolls (or drags) instead of clicking. */
  dragSlop: 8,
  /** A finger held this long before it moves drags (a slider, a map pin) instead of scrolling the page. */
  holdMs: 500,
  /** The longest a viewer's call may take (an input waits for what it changed). */
  callMs: 15_000,
  /**
   * The longest the stream waits for a capture, which takes a tenth of a second: Chrome sometimes never answers one (seen
   * with its page going away, and with the Mac locked), and browse holds the tab's next calls, inputs included, behind it.
   */
  shotMs: 3_000,
  /** A capture that fails while its tab stays open is retried after this long, with a notice at most this often. */
  retryMs: 1_000,
  noticeMs: 10_000,
}

/**
 * A `tabs` list entry (browse 0.1.5 to 0.3.0): every agent tab and every lent one, whoever opened it. What 0.3.0
 * adds (`window`, and `handoff` for one the relay holds) is not read.
 */
const ListedTab = Schema.Struct({
  tab: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  lent: Schema.optional(Schema.Boolean),
  /** The chosen id (`work-mail`) it was opened with. */
  id: Schema.optional(Schema.String),
  group: Schema.optional(Schema.String),
  /** The tab whose page opened it (a popup). */
  opener: Schema.optional(Schema.Int),
  /** When a call last used it, ISO 8601. */
  lastUsed: Schema.optional(Schema.String),
})
type ListedTab = typeof ListedTab.Type
const TabList = Schema.Struct({ tabs: Schema.Array(ListedTab) })
const Shot = Schema.Struct({ width: Schema.Number, height: Schema.Number, scale: Schema.optional(Schema.Number) })
const PageState = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  ...PageFields.fields,
})
const Size = Schema.Tuple([Schema.Number, Schema.Number])

export type Field =
  | "text"
  | "multiline"
  | "password"
  | "email"
  | "username"
  | "url"
  | "tel"
  | "number"
  | "search"
  | "one-time-code"

/** What the viewer needs to show the right keyboard. Never includes the field's value. */
export interface Focus {
  readonly editable: boolean
  readonly field?: Field
  /** The site the field belongs to, when it is in an iframe of another one. */
  readonly origin?: string
}

/** A login the page asks for, where the viewer can offer to fill it in (`login` input). */
export interface Login {
  /** The site that receives it: the iframe's when it is `embedded` in a page of another one. */
  readonly origin: string
  readonly embedded?: boolean
  readonly fields: readonly LoginField[]
}

export interface Tab {
  readonly id: string
  readonly title: string
  readonly url: string
}

/** `meta` payload of the stream; the viewer replaces its state with each one. */
export interface ChromeState {
  readonly url: string
  readonly title: string
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly targetID: string
  readonly tabs: readonly Tab[]
  readonly focus: Focus
  /** Counts taps that landed on an editable field, so the viewer reopens its keyboard on the same field. */
  readonly editTaps: number
  /** Null when the page asks for none: viewers merge each `meta` over the last one, so it is never left out. */
  readonly login: Login | null
  /** The site asked for a passkey, which only the Mac can approve. Null without one, or without the companion extension. */
  readonly passkey: PasskeyRequest | null
  /** CSS pixels of the mirrored viewport. */
  readonly viewport?: { readonly width: number; readonly height: number }
}

/**
 * Runs in browse's isolated world: what the viewer shows besides the frame, with the page's fields (`pageScript`).
 * `navigation` knows both directions.
 */
const stateScript = `(() => {
  const history = globalThis.navigation
  return {
    url: location.href,
    title: document.title,
    canGoBack: history ? history.canGoBack : window.history.length > 1,
    canGoForward: history ? history.canGoForward : false,
    ...${pageScript()},
  }
})()`

type Point = { readonly x: number; readonly y: number }

/** What the adapter keeps for one browse resource between its stream, its inputs and its snapshots. */
interface View {
  entry: Entry
  /** The followed tab: the resource's (`meta.targetID`), or the one Alexandre picked in the viewer. */
  tab?: number
  /** The resource's `targetID` the view last followed: only a new one takes the view off Alexandre's pick. */
  assigned?: number
  controlled: boolean
  focus: Focus
  editTaps: number
  login?: Found
  passkey?: PasskeyRequest
  /** The iframe (its selector) that has the focus, if one does. */
  frame?: string
  /**
   * The page is read by the stream and after inputs, at the same time: how many readings began, and the newest one
   * whose answer counts. An older one that comes late is of a page or a focus already gone.
   */
  reads: number
  read: number
  /** The documents a secret went to (an iframe's selector, or the tab's page), by tab, to empty once control ends. */
  secrets: Map<number, Set<string | undefined>>
  /** The last click or Enter, which may have sent a login. */
  sentAt: number
  /** The listed tabs the resource holds (the tab menu). */
  tabs: readonly ListedTab[]
  page?: Pick<ChromeState, "url" | "title" | "canGoBack" | "canGoForward">
  /** CSS pixels of the newest frame, which normalized input maps to. */
  viewport?: { width: number; height: number }
  sink?: StreamSink
  /** The state is read again with the next capture. */
  stale: boolean
  /** The next capture follows at once (after an input). */
  hurry: boolean
  /** Inputs queued or running, and when the last one came or ended (`browseSettings.activeMs`). */
  working: number
  usedAt: number
  wake?: () => void
  gesture?: { readonly start: Point; last: Point; readonly at: number; mode?: "scroll" | "drag" }
  /** Inputs run one after another, in order. */
  queue: Promise<unknown>
  /** A wheel scroll waiting its turn: more wheel input adds to it, so a trackpad's flood becomes a few calls. */
  wheel?: { dx: number; dy: number }
}

/** A browse resource's tab is locked in place while a handoff waits on it (`Resources.handoffCapabilities`). */
export function handoffLocked(entry: Pick<Entry, "handoff" | "capabilities">) {
  return entry.handoff !== undefined || entry.capabilities?.tabs === false
}

/**
 * The tabs a browse resource holds. Entries written before rev. 2026-11-22 have none but the tab they followed.
 */
export function heldTabs(entry: Pick<Entry, "meta" | "tabs">): readonly BrowseTab[] {
  if (entry.tabs) return entry.tabs
  const followed = tabNumber(entry.meta.kind === "chrome" ? entry.meta.targetID : undefined)
  return followed === undefined ? [] : [{ tab: followed }]
}

/**
 * The listed tabs a resource holds, and the popups they opened (browse lists each one's `opener`, and reports the same
 * tabs as a call's `newTabs`) that no resource holds yet (`held`).
 */
function owned(listed: readonly ListedTab[], entry: Pick<Entry, "meta" | "tabs">, held: ReadonlySet<number>) {
  const mine = new Set(heldTabs(entry).map((item) => item.tab))
  const opened = (item: ListedTab) =>
    !mine.has(item.tab) && !held.has(item.tab) && item.opener !== undefined && mine.has(item.opener)
  // A popup's own popups join too.
  for (let popup = listed.find(opened); popup; popup = listed.find(opened)) mine.add(popup.tab)
  return listed.filter((item) => mine.has(item.tab))
}

/**
 * The tab a browse resource shows among its own: the followed one while it is open, else (not while a handoff waits:
 * only its tab counts then) the one a call used last.
 */
export function pick(tabs: readonly ListedTab[], followed: string | undefined, locked: boolean) {
  const found = tabs.find((tab) => String(tab.tab) === followed)
  if (found || locked) return found
  const used = (tab: ListedTab) => Date.parse(tab.lastUsed ?? "") || 0
  return tabs.toSorted((a, b) => used(b) - used(a) || b.tab - a.tab)[0]
}

/** What a resource keeps of a listed tab. */
const kept = (tab: ListedTab): BrowseTab => ({
  tab: tab.tab,
  ...(tab.id === undefined ? {} : { id: tab.id }),
  ...(tab.group === undefined ? {} : { group: tab.group }),
})

/** The browse resources' adapter. `companion`: the extension that hears of passkey requests, where there is one. */
export function makeBrowseAdapter(companion?: Companion) {
  const views = new Map<string, View>()

  const viewOf = (entry: Entry) => {
    const existing = views.get(entry.id)
    if (existing) {
      existing.entry = entry
      return existing
    }
    const assigned = tabNumber(entry.meta.kind === "chrome" ? entry.meta.targetID : undefined)
    const view: View = {
      entry,
      ...(assigned === undefined ? {} : { assigned }),
      controlled: false,
      focus: { editable: false },
      editTaps: 0,
      reads: 0,
      read: 0,
      secrets: new Map(),
      sentAt: 0,
      tabs: [],
      stale: true,
      hurry: false,
      working: 0,
      usedAt: 0,
      queue: Promise.resolve(),
    }
    views.set(entry.id, view)
    return view
  }

  /** Every agent tab and every lent one, whoever opened it. */
  const list = async (signal?: AbortSignal) => {
    const listed = jsonOf(await callTool("tabs", { action: "list" }, { signal, timeoutMs: 5_000 }), TabList)
    if (!listed) throw new RelayError("refused", "browse tabs: resposta inesperada do relay.")
    return listed.tabs
  }

  /** The listed tabs the resource holds; the broker adds popups (`probe`) and tells the view (`update`). */
  const mine = (view: View, listed: readonly ListedTab[]) => {
    const held = new Set([
      ...heldTabs(view.entry).map((item) => item.tab),
      ...(view.tab === undefined ? [] : [view.tab]),
    ])
    return listed.filter((item) => held.has(item.tab))
  }

  /** The tab to act on: the handoff's while one waits, else the followed one, else the resource's last used. */
  const tabOf = async (view: View, signal?: AbortSignal) => {
    const assigned = tabNumber(view.entry.meta.kind === "chrome" ? view.entry.meta.targetID : undefined)
    if (handoffLocked(view.entry)) {
      if (assigned === undefined) throw new Error("A aba do handoff não está aberta.")
      return (view.tab = assigned)
    }
    if (view.tab !== undefined) return view.tab
    if (assigned !== undefined) return (view.tab = assigned)
    const found = pick(mine(view, await list(signal)), undefined, false)
    if (!found) throw new Error("O agente não tem nenhuma aba aberta no navegador.")
    return (view.tab = found.tab)
  }

  const capture = async (tab: number, quality: number, signal?: AbortSignal, timeoutMs = browseSettings.callMs) => {
    const output = await callTool("screenshot", { tab, format: "jpeg", quality, scale: "css" }, { signal, timeoutMs })
    const data = imageOf(output)
    const shot = jsonOf(output, Shot)
    if (!data || !shot) throw new RelayError("refused", "browse screenshot: resposta sem imagem.")
    return { data, width: shot.width, height: shot.height, scale: shot.scale ?? 1 }
  }

  /** Keeps the page's focused field and login, each of the document that has it, unless a newer reading already did. */
  const settle = async (view: View, tab: number, page: PageFields, read: number) => {
    const found = await follow(tab, page)
    if (view.tab !== tab || read < view.read) return false
    view.read = read
    const focus = decodeFocus(found.focus)
    view.focus = focus.editable && found.origin !== page.origin ? { ...focus, origin: found.origin } : focus
    view.login = found.login
    view.frame = found.frame
    return true
  }

  /** Whatever was being read is of what the view showed before. */
  const outdate = (view: View) => {
    view.read = ++view.reads
    view.stale = true
  }

  /** The view shows another tab: nothing of the previous one's page stays. */
  const turn = (view: View, tab: number | undefined) => {
    view.tab = tab
    view.page = undefined
    view.focus = { editable: false }
    view.login = undefined
    view.frame = undefined
    outdate(view)
  }

  const state = (view: View): ChromeState => {
    const listed = view.tabs.find((tab) => tab.tab === view.tab)
    const shown = handoffLocked(view.entry) ? view.tabs.filter((tab) => tab.tab === view.tab) : view.tabs
    return {
      url: view.page?.url ?? listed?.url ?? "",
      title: view.page?.title ?? listed?.title ?? "",
      canGoBack: view.page?.canGoBack ?? false,
      canGoForward: view.page?.canGoForward ?? false,
      targetID: view.tab === undefined ? "" : String(view.tab),
      tabs: shown.map((tab) => ({ id: String(tab.tab), title: tab.title, url: tab.url })),
      focus: view.focus,
      editTaps: view.editTaps,
      login: view.login ? shownLogin(view.login, view.page?.url) : null,
      passkey: view.passkey ?? null,
      ...(view.viewport
        ? { viewport: { width: Math.round(view.viewport.width), height: Math.round(view.viewport.height) } }
        : {}),
    }
  }

  const publish = (view: View) => view.sink?.meta({ ...state(view) })

  const hurry = (view: View) => {
    view.hurry = true
    view.wake?.()
  }

  /** Reads the tab list and the page's state; a failure leaves the previous ones. */
  const refresh = async (view: View, tab: number, signal: AbortSignal) => {
    const read = ++view.reads
    const [tabs, page] = await Promise.all([
      list(signal).catch(() => undefined),
      evaluate(tab, stateScript)
        .then((output) => jsonOf(output, PageState))
        .catch(() => undefined),
    ])
    if (tabs) view.tabs = mine(view, tabs)
    if (!page || view.tab !== tab) return
    if (!(await settle(view, tab, page, read))) return void (view.stale = true)
    view.page = { url: page.url, title: page.title, canGoBack: page.canGoBack, canGoForward: page.canGoForward }
  }

  const probeFocus = async (view: View, tapped: boolean) => {
    const tab = view.tab
    if (tab === undefined) return
    const read = ++view.reads
    const page = await evaluate(tab, pageScript()).then(
      (output) => jsonOf(output, PageFields),
      () => undefined,
    )
    if (!page) return
    const before = JSON.stringify([view.focus, view.login])
    await settle(view, tab, page, read)
    const edited = tapped && view.focus.editable
    if (!edited && before === JSON.stringify([view.focus, view.login])) return
    if (edited) view.editTaps++
    publish(view)
  }

  /** Queues work on the followed tab after the inputs before it; the stream captures again once it is done. */
  const enqueue = <A>(view: View, work: (tab: number) => Promise<A>) => {
    const run = view.queue.then(async () => work(await tabOf(view)))
    view.queue = run.catch(() => undefined)
    view.working++
    return run.finally(() => {
      view.working--
      view.usedAt = Date.now()
      hurry(view)
    })
  }

  const act = (view: View, name: string, args: Record<string, unknown>) =>
    enqueue(view, (tab) => callTool(name, { tab, ...args }, { timeoutMs: browseSettings.callMs }))

  const wheel = (view: View, dx: number, dy: number) => {
    if (view.wheel) {
      view.wheel.dx += dx
      view.wheel.dy += dy
      return
    }
    const pending = { dx, dy }
    view.wheel = pending
    void enqueue(view, (tab) => {
      if (view.wheel === pending) view.wheel = undefined
      return callTool(
        "scroll",
        { tab, deltaX: round(pending.dx), deltaY: round(pending.dy) },
        { timeoutMs: browseSettings.callMs },
      )
    }).catch(() => undefined)
  }

  /** CSS pixels of the newest frame, which normalized input maps to (read from the page before the first frame). */
  const viewport = async (view: View) => {
    if (view.viewport) return view.viewport
    const size = jsonOf(await evaluate(await tabOf(view), "[innerWidth, innerHeight]"), Size)
    if (!size) throw new Error("O tamanho da aba não pôde ser lido.")
    return (view.viewport = { width: size[0], height: size[1] })
  }

  const point = async (view: View, x: number, y: number): Promise<Point> => {
    const size = await viewport(view)
    return { x: round(Math.min(x * size.width, size.width - 1)), y: round(Math.min(y * size.height, size.height - 1)) }
  }

  /**
   * A finger (or the Mac's mouse) that stays put clicks where it lifts; one that moves past `dragSlop` scrolls the
   * page like a phone browser, or drags when it was held `holdMs` first. Only the first finger counts.
   */
  const touch = async (view: View, event: Extract<Input, { type: "touch" }>) => {
    if ((event.pointer ?? 0) !== 0) return
    if (event.phase === "cancelled") return void (view.gesture = undefined)
    const at = await point(view, event.x, event.y)
    if (event.phase === "began") return void (view.gesture = { start: at, last: at, at: Date.now() })
    const gesture = view.gesture
    if (!gesture) return
    if (!gesture.mode && Math.hypot(at.x - gesture.start.x, at.y - gesture.start.y) < browseSettings.dragSlop) {
      if (event.phase === "moved") return
      view.gesture = undefined
      await act(view, "click", { x: at.x, y: at.y })
      view.sentAt = Date.now()
      return void probeFocus(view, true)
    }
    gesture.mode ??= Date.now() - gesture.at >= browseSettings.holdMs ? "drag" : "scroll"
    if (event.phase === "ended") view.gesture = undefined
    if (gesture.mode === "drag") {
      gesture.last = at
      if (event.phase === "ended") await act(view, "drag", { from: gesture.start, to: at })
      return
    }
    const delta = { x: gesture.last.x - at.x, y: gesture.last.y - at.y }
    gesture.last = at
    if (Math.abs(delta.x) + Math.abs(delta.y) >= 1) await act(view, "scroll", { deltaX: delta.x, deltaY: delta.y })
  }

  const navigate = async (view: View, event: Extract<Input, { type: "navigate" }>) => {
    // The broker refuses these first (`capabilities`); a handoff's tab never leaves its page from the viewer.
    if (handoffLocked(view.entry)) throw new Error("not_allowed")
    if (event.action === "tab") {
      const target = view.tabs.find((tab) => String(tab.tab) === event.target)
      if (!target || target.tab === view.tab) return
      turn(view, target.tab)
      publish(view)
      return hurry(view)
    }
    if (event.action === "url" && !event.url?.trim()) return
    await act(
      view,
      "navigate",
      event.action === "url"
        ? { url: normalizeURL(event.url ?? ""), waitUntil: "commit" }
        : { action: event.action, waitUntil: "commit" },
    )
    outdate(view)
  }

  /** Between the starts of two captures now. */
  const gap = (view: View, economy: boolean) => {
    if (!view.controlled) return economy ? browseSettings.economyMs : browseSettings.watchingMs
    const active = view.working > 0 || Date.now() - view.usedAt < browseSettings.activeForMs
    return active ? browseSettings.activeMs : browseSettings.controlledMs
  }

  /** Remembers that a secret is about to go to `frame` of the tab. */
  const secret = (view: View, tab: number, frame: string | undefined) => {
    view.secrets.set(tab, (view.secrets.get(tab) ?? new Set()).add(frame))
  }

  /** Before Alexandre types in a password field with the keyboard: it is emptied too when control ends. */
  const guard = async (view: View) => {
    if (view.focus.field !== "password" || view.tab === undefined) return
    secret(view, view.tab, view.frame)
    await markFocused(view.tab, view.frame).catch(() => undefined)
  }

  /** Types a login in the tab and site Alexandre saw (`target`, `origin`), or nowhere. */
  const login = async (view: View, event: Extract<Input, { type: "login" }>) => {
    const known = view.login
    const result = await enqueue(view, async (tab) => {
      if (String(tab) !== event.target || known?.origin !== event.origin) return "changed" as const
      if (event.password || event.code) secret(view, tab, known.frame)
      return fillLogin(tab, event, known)
    }).catch(() => "failed" as const)
    void probeFocus(view, false)
    return result
  }

  /** Alexandre touched the tab: its passkey requests come to the viewer from now on, until control ends. */
  const watch = (view: View) => {
    if (view.tab === undefined) return
    companion?.hold(view.entry.id, view.tab, (request) => {
      view.passkey = request
      publish(view)
    })
  }

  /** Waits `ms` before the next capture, or less when an input or the end of the stream comes first. */
  const pause = (view: View, ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (view.hurry || ms <= 0 || signal.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener("abort", done)
        view.wake = undefined
        resolve()
      }
      const timer = setTimeout(done, ms)
      view.wake = done
      signal.addEventListener("abort", done, { once: true })
    })

  return {
    kind: "chrome",

    /**
     * One `tabs` list per probe for every browse resource: each keeps the listed tabs it holds and the popups they
     * opened, and follows one of them.
     */
    async probe(entries: readonly Entry[]) {
      if (entries.length === 0) return new Map<string, Probe>()
      const stopped = () => new Map(entries.map((entry): [string, Probe] => [entry.id, { status: "stopped" }]))
      const listed = await list().catch(() => undefined)
      // No relay (or a refused token) says nothing about the agents' tabs.
      if (!listed) return stopped()
      // A browser that is away (asleep, restarting) lists no tabs: only a connected one says the tabs closed.
      if (listed.length === 0 && !(await extensionConnected())) return stopped()
      const endpoint = await relayEndpoint()
      const held = new Set(entries.flatMap((entry) => heldTabs(entry).map((item) => item.tab)))
      return new Map(
        entries.map((entry): [string, Probe] => {
          const tabs = owned(listed, entry, held)
          const meta = entry.meta.kind === "chrome" ? entry.meta : undefined
          const target = pick(tabs, meta?.targetID, handoffLocked(entry))
          if (!target) return [entry.id, { status: handoffLocked(entry) ? "stopped" : "gone", tabs: tabs.map(kept) }]
          return [
            entry.id,
            {
              status: "running",
              meta: {
                kind: "chrome",
                ...(meta?.browse === undefined ? {} : { browse: meta.browse }),
                cdp: endpoint,
                targetID: String(target.tab),
                url: target.url,
                title: target.title,
              },
              tabs: tabs.map(kept),
            },
          ]
        }),
      )
    },

    /**
     * The tab a registration names in `targetID`, by browse's integer or a chosen id (`work-mail`), which must be open:
     * followed by its integer. A handoff's resource exists only once its tab does.
     */
    async identify(meta: Resources.Meta): Promise<Resources.Meta> {
      if (meta.kind !== "chrome" || !meta.browse || meta.targetID === undefined) return meta
      const wanted = meta.targetID.trim()
      const tab = (await list()).find((item) => String(item.tab) === wanted || item.id === wanted)
      if (!tab) throw new Error("A aba do handoff não está aberta.")
      return { ...meta, cdp: await relayEndpoint(), targetID: String(tab.tab), url: tab.url, title: tab.title }
    },

    async snapshot(entry: Entry): Promise<Image> {
      const view = viewOf(entry)
      const shot = await capture(await tabOf(view), 80)
      return { mime: "image/jpeg", data: shot.data, width: shot.width, height: shot.height }
    },

    async stream(entry: Entry, sink: StreamSink, signal: AbortSignal) {
      const view = viewOf(entry)
      view.sink = sink
      view.stale = true
      let size = { width: 0, height: 0 }
      let previous: Uint8Array | undefined
      let stateAt = 0
      let noticeAt = 0
      let reading = false
      try {
        while (!signal.aborted) {
          const started = Date.now()
          await sink.whenReady?.(signal)
          if (signal.aborted) return
          view.hurry = false
          const economy = sink.profile?.() === "economy"
          const tab = await tabOf(view, signal)
          const at = Date.now()
          const shot = await capture(
            tab,
            economy ? browseSettings.economyQuality : browseSettings.quality,
            signal,
            browseSettings.shotMs,
          ).then(
            (frame) => ({ frame }),
            (error: unknown) => ({ error }),
          )
          if (signal.aborted) return
          if ("error" in shot) {
            const error = shot.error
            const late = error instanceof RelayError && error.reason === "cancelled"
            if (!late && !(error instanceof RelayError && error.reason === "tool")) throw error
            const listed = await list(signal)
            view.tabs = mine(view, listed)
            // The tab closed: a handoff's has no replacement; otherwise the resource's last used tab takes over.
            if (!listed.some((item) => item.tab === tab)) {
              if (handoffLocked(view.entry)) throw new Error("A aba do handoff foi fechada.")
              const next = pick(view.tabs, undefined, false)
              if (!next) throw new Error("O agente não tem mais abas abertas no navegador.")
              turn(view, next.tab)
              continue
            }
            if (Date.now() - noticeAt >= browseSettings.noticeMs) {
              noticeAt = Date.now()
              sink.notice?.(
                late
                  ? "O navegador está demorando a entregar a imagem da aba."
                  : `O navegador não deixou capturar a aba: ${error.message}`,
              )
            }
            if (!late) await pause(view, browseSettings.retryMs, signal)
            continue
          }
          const frame = shot.frame
          if (frame.width !== size.width || frame.height !== size.height) {
            size = { width: frame.width, height: frame.height }
            previous = undefined
            sink.hello({ format: "jpeg", width: frame.width, height: frame.height })
            view.stale = true
          }
          view.viewport = { width: frame.width / frame.scale, height: frame.height / frame.scale }
          // An unchanged page is not sent again: viewers keep the last frame, and a joining one gets it from the broker.
          if (!previous || !same(previous, frame.data)) {
            previous = frame.data
            sink.frame(frame.data, { keyframe: true, capturedAt: at })
          }
          // Beside the captures: on a busy page these reads take longer than a capture, and would hold the next one.
          if (!reading && (view.stale || Date.now() - stateAt >= browseSettings.stateMs)) {
            view.stale = false
            stateAt = Date.now()
            reading = true
            void refresh(view, tab, signal).finally(() => {
              reading = false
              publish(view)
            })
          }
          await pause(view, started + gap(view, economy) - Date.now(), signal)
        }
      } finally {
        if (view.sink === sink) view.sink = undefined
      }
    },

    async input(entry: Entry, event: Input) {
      const view = viewOf(entry)
      view.controlled = true
      view.usedAt = Date.now()
      watch(view)
      switch (event.type) {
        case "touch":
          return touch(view, event)
        case "scroll": {
          // browse scrolls the page's own scroller: the wheel's point cannot be passed on.
          const size = await viewport(view)
          return wheel(view, event.dx * size.width, event.dy * size.height)
        }
        case "key": {
          if (event.key.length === 1) await guard(view)
          if (event.key === "Enter") view.sentAt = Date.now()
          await act(view, "press", { key: combo(event) })
          if (event.key === "Tab" || event.key === "Enter" || event.key === "Escape") void probeFocus(view, false)
          return
        }
        case "text":
          // Never log `event.text` (it may be a password), nor an error that could carry it.
          if (event.text.length === 0) return
          await guard(view)
          await act(view, "type", { text: event.text }).catch(() => {
            throw new Error("browse type failed")
          })
          return
        case "passkey":
          if (companion?.answer(entry.id, event.id, event.action) && event.action === "approve")
            view.sink?.notice?.("A aba está na frente no Chrome do Mac: peça a passkey de novo por lá e aprove.")
          return
        case "navigate":
          return navigate(view, event)
        case "button":
          if (event.button === "back") return navigate(view, { type: "navigate", action: "back" })
          return
      }
    },

    async login(entry: Entry, event: Extract<Input, { type: "login" }>) {
      const view = viewOf(entry)
      view.controlled = true
      watch(view)
      return login(view, event)
    },

    async released(entry: Entry) {
      const view = views.get(entry.id)
      if (!view) return
      view.controlled = false
      companion?.drop(entry.id)
      // Control taken again is Alexandre back at the page: what he left is his until he gives it back once more.
      const back = () => view.controlled
      await Promise.all(
        [...view.secrets].map(async ([tab, frames]) => {
          await sweep(tab, [...frames], { sentAt: view.sentAt, stop: back })
          if (!back()) view.secrets.delete(tab)
        }),
      )
      hurry(view)
    },

    /**
     * The resource moved to another tab (the agent's call, a handoff that starts on its tab), gained or lost tabs, or
     * its locks changed: the stream follows without ending.
     */
    async update(entry: Entry) {
      const view = views.get(entry.id)
      if (!view) return
      view.entry = entry
      const assigned = tabNumber(entry.meta.kind === "chrome" ? entry.meta.targetID : undefined)
      // Alexandre's pick from the tab menu stays until the resource follows a new tab, a handoff starts, or the tab
      // went to another resource.
      const follow =
        assigned !== view.assigned ||
        handoffLocked(entry) ||
        (view.tab !== undefined && !heldTabs(entry).some((item) => item.tab === view.tab))
      view.assigned = assigned
      if (follow && assigned !== view.tab) turn(view, assigned)
      view.stale = true
      publish(view)
      hurry(view)
    },

    async forget(entry: Entry) {
      views.delete(entry.id)
    },
  } satisfies Adapter
}

/** `press` takes "Control+Shift+K"-style combos with DOM key names. */
function combo(event: Extract<Input, { type: "key" }>) {
  const names = { shift: "Shift", control: "Control", alt: "Alt", meta: "Meta" } as const
  return [...(event.modifiers ?? []).map((modifier) => names[modifier]), event.key].join("+")
}

const round = (value: number) => Math.round(value * 10) / 10

const same = (a: Uint8Array, b: Uint8Array) =>
  a.byteLength === b.byteLength &&
  Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength))

/** Normalizes what the viewer typed into the address bar. */
function normalizeURL(input: string) {
  const value = input.trim()
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[^/:]+:\d+/.test(value)) return value
  const local = /^(localhost|127\.|\[::1\]|0\.0\.0\.0|10\.|192\.168\.|[^/:]+\.local\b)/i.test(value)
  return `${local ? "http" : "https"}://${value}`
}

/** What the viewer learns of a login: never where its fields are in the page. */
function shownLogin(login: Found, url: string | undefined): Login {
  const page = url === undefined ? undefined : URL.parse(url)?.origin
  return {
    origin: login.origin,
    ...(login.frame && page !== login.origin ? { embedded: true } : {}),
    fields: login.fields,
  }
}

const fields = new Set<string>([
  "text",
  "multiline",
  "password",
  "email",
  "username",
  "url",
  "tel",
  "number",
  "search",
  "one-time-code",
])

function decodeFocus(value: unknown): Focus {
  if (typeof value !== "object" || value === null || !("editable" in value) || value.editable !== true)
    return { editable: false }
  const field = "field" in value && typeof value.field === "string" && fields.has(value.field) ? value.field : "text"
  // `fields` holds exactly the `Field` literals.
  return { editable: true, field: field as Field }
}

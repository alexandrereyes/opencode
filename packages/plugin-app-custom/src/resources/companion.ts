import { Option, Schema } from "effect"
import type { ServerWebSocket } from "bun"

/**
 * The server's side of the Chrome companion extension (`extension/`, `docs/browse-handoff-remoto.md`, Passkeys): tells
 * it which tab Alexandre controls, for as long as he does, and passes on that tab's passkey requests and his answers.
 * The extension can only refuse requests, and its messages open nothing here: without one connected, everything else
 * works as before. Loopback only, from the extension's own origin, which no web page can send.
 */

/** The extension's ID, fixed by its manifest's `key`. */
export const companionID = "oglhkmegnnbmgpfagmaobedikajnpfpp"

export const companionSettings = {
  /** A lease ends by itself this long after its last renewal (the server died, the Mac slept). */
  leaseMs: 20_000,
  /** Also keeps the extension's worker awake, which Chrome stops after 30 s without one. */
  renewMs: 8_000,
}

/** A passkey request of the controlled tab, waiting for Alexandre. */
export interface PasskeyRequest {
  readonly id: string
  /** The site that asked: the page's, or an iframe's in it. */
  readonly origin: string
  readonly kind: "get" | "create"
}

const Message = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("asked"),
    id: Schema.String.check(Schema.isMaxLength(64)),
    tab: Schema.Int,
    origin: Schema.String.check(Schema.isMaxLength(2_000)),
    kind: Schema.Literals(["get", "create"]),
  }),
  Schema.Struct({ type: Schema.Literal("ended"), id: Schema.String.check(Schema.isMaxLength(64)) }),
])
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Message))

/** What a socket of the resources server carries when it is the companion's. */
export type CompanionData = { readonly companion: true }

interface Hold {
  readonly control: string
  tab: number
  touchedAt: number
  /** When the extension was last told. */
  toldAt: number
  /** The tab's request changed (none: it is over). */
  readonly asked: (request: PasskeyRequest | undefined) => void
  request?: PasskeyRequest
}

export function makeCompanion() {
  const sockets = new Set<ServerWebSocket<CompanionData>>()
  /** The controlled tab, by resource. The extension follows one: the last Alexandre touched. */
  const holds = new Map<string, Hold>()
  let timer: ReturnType<typeof setInterval> | undefined

  const current = () => [...holds.values()].toSorted((a, b) => b.touchedAt - a.touchedAt)[0]
  const send = (message: object) => sockets.forEach((socket) => socket.send(JSON.stringify(message)))
  const lease = (hold: Hold) => {
    hold.toldAt = Date.now()
    send({
      type: "lease",
      tab: hold.tab,
      control: hold.control,
      ms: companionSettings.leaseMs,
      touched: Date.now() - hold.touchedAt,
    })
  }
  const show = (hold: Hold, request: PasskeyRequest | undefined) => {
    if (hold.request === request) return
    hold.request = request
    hold.asked(request)
  }
  const renew = () => {
    const hold = current()
    if (hold) lease(hold)
  }

  return {
    /** Alexandre controls `tab` of `resource` and just touched it. `asked` hears of its passkey requests. */
    hold(resource: string, tab: number, asked: Hold["asked"]) {
      const held = holds.get(resource)
      const hold = held ?? { control: crypto.randomUUID(), tab, touchedAt: 0, toldAt: 0, asked }
      const told = held?.tab === tab && Date.now() - hold.toldAt < 1_000
      if (held && held.tab !== tab) show(hold, undefined)
      hold.tab = tab
      hold.touchedAt = Date.now()
      holds.set(resource, hold)
      if (!told) lease(hold)
      if (timer) return
      timer = setInterval(renew, companionSettings.renewMs)
      timer.unref()
    },
    /** He gave it back. */
    drop(resource: string) {
      const hold = holds.get(resource)
      if (!hold) return
      holds.delete(resource)
      show(hold, undefined)
      if (holds.size > 0) return renew()
      clearInterval(timer)
      timer = undefined
      send({ type: "release" })
    },
    /** His answer to the request `id` shown for `resource`; false when it is over. */
    answer(resource: string, id: string, action: "decline" | "approve") {
      const hold = holds.get(resource)
      if (hold?.request?.id !== id) return false
      send({ type: action, id })
      show(hold, undefined)
      return true
    },
    /** Whether a connection is the extension's. */
    accepts: (request: Request) => request.headers.get("origin") === `chrome-extension://${companionID}`,
    open(socket: ServerWebSocket<CompanionData>) {
      sockets.add(socket)
      renew()
    },
    message(text: string) {
      const message = Option.getOrUndefined(decode(text))
      if (!message) return
      if (message.type === "ended") {
        const hold = [...holds.values()].find((item) => item.request?.id === message.id)
        return hold && show(hold, undefined)
      }
      const hold = current()
      // Not the controlled tab any more: the extension's lease already says so, and its request ends there.
      if (hold?.tab === message.tab) show(hold, { id: message.id, origin: message.origin, kind: message.kind })
    },
    close(socket: ServerWebSocket<CompanionData>) {
      sockets.delete(socket)
      if (sockets.size === 0) holds.forEach((hold) => show(hold, undefined))
    },
  }
}

export type Companion = ReturnType<typeof makeCompanion>

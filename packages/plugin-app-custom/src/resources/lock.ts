import { localCommand } from "../browser-handoff/local-command.js"
import { tabNumber, type BrowseTab, type TabRef } from "./adapters/browse-relay.js"
import type { Resources } from "./rpc.js"

/** A resource Alexandre controls now. */
export interface Lock {
  readonly id: string
  readonly kind: Resources.Kind
  readonly label: string
  readonly meta: Resources.Meta
  readonly owner?: Resources.Owner
  readonly expiresAt: number
  /** rev. 2026-11-22: a browse resource's tabs, which no session's browse call may name while he holds it. */
  readonly tabs?: readonly BrowseTab[]
}

const kindNames = {
  "ios-simulator": "o simulador iOS",
  "android-emulator": "o emulador Android",
  chrome: "o navegador",
} as const

/**
 * The lock that refuses a shell command of session `sessionID`, if any. A device of the rig refuses every command of
 * the session it was given to (what reaches it, an `adb` through `ssh` or a script, need not name it) and any other
 * session's command, of the same family or not, that contains its name, serial or UDID. A browse resource refuses commands that
 * reach its relay's port, and `browse` commands that name one of its tabs, by integer or chosen id.
 */
export function blocking(command: string, locks: readonly Lock[], sessionID?: string) {
  return locks.find((lock) =>
    lock.meta.kind === "chrome"
      ? blocksBrowse(localCommand(command), lock)
      : (sessionID !== undefined && lock.owner?.sessionID === sessionID) ||
        identifiers(lock.meta).some((token) => mentions(command.toLowerCase(), token.toLowerCase())),
  )
}

/**
 * Whether a browse call would act on a tab of a locked browse resource (rev. 2026-11-22: every session may use every
 * tab): one it names by integer or chosen id (`namedTabs`), or a group it closes whole.
 */
export function namesLockedTab(lock: Lock, refs: readonly TabRef[], group: string | undefined) {
  const tabs = lockedTabs(lock)
  return (
    refs.some((ref) => tabs.some((item) => (typeof ref === "number" ? item.tab === ref : item.id === ref))) ||
    (group !== undefined && tabs.some((item) => item.group === group))
  )
}

/**
 * The refusal of an agent's browse call while Alexandre controls a browse resource (`browse.ts`): its own session's
 * (`own`, which gets the hand-back notice), or another session's tab the call names.
 */
export function browseRefusal(whose: "own" | "other" = "own") {
  if (whose === "other")
    return [
      "Alexandre está controlando pelo app a aba do navegador que esta chamada do browse usaria (uma aba de outra sessão), então ela foi bloqueada.",
      "Use uma aba sua ou aguarde ele devolver o controle (até 2 minutos sem toque); esta sessão não recebe aviso.",
      "Não tente contornar a trava pelo shell ou pela CLI do browse.",
    ].join(" ")
  return [
    "Alexandre está controlando pelo app a aba do navegador que esta sessão usa pelo browse, então esta chamada do browse foi bloqueada.",
    "Aguarde ele devolver o controle (ou 2 minutos sem toque): você receberá um aviso.",
    "Não tente contornar a trava por outra aba, por outra sessão, pelo shell ou pela CLI do browse.",
  ].join(" ")
}

export function refusal(lock: Lock) {
  return `Alexandre está usando ${kindNames[lock.kind]} ${lock.label}; aguarde ele devolver o controle (ou 2 minutos sem toque) antes de usar esse recurso. Não tente contornar a trava com outro comando.`
}

export function returned(input: {
  readonly kind: Lock["kind"]
  readonly label: string
  readonly reason: "returned" | "expired"
}) {
  const how =
    input.reason === "expired" ? "e o controle voltou para você depois de 2 minutos sem toque" : "e devolveu o controle"
  return `Alexandre interagiu com ${kindNames[input.kind]} ${input.label} ${how}. Reavalie a tela (estado, foco e navegação podem ter mudado) antes de continuar.`
}

function identifiers(meta: Exclude<Resources.Meta, Resources.ChromeMeta>) {
  return (meta.kind === "ios-simulator" ? [meta.udid, meta.name] : [meta.serial, meta.avd]).flatMap((value) =>
    value ? [value] : [],
  )
}

function blocksBrowse(command: string, lock: Lock) {
  const port = lock.meta.kind === "chrome" && lock.meta.cdp ? URL.parse(lock.meta.cdp)?.port : undefined
  if (port && mentions(command, `:${port}`)) return true
  return (
    /(^|[\s;&|(])browse\s/.test(command) &&
    lockedTabs(lock)
      .flatMap((item) => [String(item.tab), ...(item.id ? [item.id] : [])])
      .some((token) => mentions(command, token))
  )
}

/** A locked browse resource's tabs, the one it follows included. */
function lockedTabs(lock: Lock): readonly BrowseTab[] {
  if (lock.meta.kind !== "chrome" || lock.meta.browse === undefined) return []
  const followed = tabNumber(lock.meta.targetID)
  const tabs = lock.tabs ?? []
  return followed === undefined || tabs.some((item) => item.tab === followed) ? tabs : [...tabs, { tab: followed }]
}

function mentions(command: string, token: string) {
  if (token.startsWith(":")) return new RegExp(`${escape(token)}(?![0-9])`).test(command)
  return new RegExp(`(^|[^A-Za-z0-9_.-])${escape(token)}($|[^A-Za-z0-9_.-])`).test(command)
}

function escape(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

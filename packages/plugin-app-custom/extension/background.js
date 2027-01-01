import { belongs, mayAttach, requestOrigin } from "./policy.js"

/**
 * The MyAgents companion for passkeys (`docs/browse-handoff-remoto.md`, Passkeys). While Alexandre controls a tab from
 * MyAgents, a passkey prompt of Chrome would open at the Mac, where nobody sees it, and hang the page. The server tells
 * this extension which tab that is (`lease`, renewed every few seconds); only then, and only while nobody uses this
 * Chrome at the Mac, it takes the passkey requests (`chrome.webAuthenticationProxy`), shows the tab's own ones in
 * MyAgents and refuses them, so the site offers its other ways in. It never approves one, and stores nothing.
 */

const proxy = chrome.webAuthenticationProxy
/** What a page gets when a person declines: sites then offer another way. */
const declined = { name: "NotAllowedError", message: "The operation either timed out or was not allowed." }
/** An unanswered request is refused before sites give up on it. */
const answerMs = 90_000

/** @type {{ tab: number, control: string, until: number, touchedAt: number, paused?: boolean } | undefined} */
let lease
/** @type {WebSocket | undefined} */
let socket
let attached = false
/** The request shown in MyAgents. @type {{ id: number, kind: "get" | "create", timer: ReturnType<typeof setTimeout> } | undefined} */
let pending
/** Turning the proxy on and off runs in order. */
let turn = Promise.resolve()

const send = (message) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message))

async function allowed() {
  if (!lease) return false
  const [windows, idle] = await Promise.all([chrome.windows.getAll(), chrome.idle.queryState(30)])
  return mayAttach(lease, windows, idle, Date.now())
}

/** Turns the proxy on or off as `allowed` says. A worker that just started may find it on from before. */
function settle(force = false) {
  turn = turn
    .then(async () => {
      const wanted = await allowed()
      if (wanted === attached && !force) return
      if (!wanted) {
        forget()
        await proxy.detach()
        attached = false
        return
      }
      if (attached) return
      // A message means another extension has it.
      attached = (await proxy.attach()) === undefined
    })
    .catch(() => undefined)
  return turn
}

/** The shown request is over, whoever ended it. */
function forget() {
  if (!pending) return
  clearTimeout(pending.timer)
  send({ type: "ended", id: String(pending.id) })
  pending = undefined
}

const refuse = (kind, requestId) =>
  (kind === "get"
    ? proxy.completeGetRequest({ requestId, error: declined })
    : proxy.completeCreateRequest({ requestId, error: declined })
  ).catch(() => undefined)

async function asked(kind, info) {
  const current = lease
  const origin = requestOrigin(info.requestDetailsJson)
  const [frames, tabs] = current
    ? await Promise.all([
        chrome.webNavigation.getAllFrames({ tabId: current.tab }).catch(() => null),
        chrome.tabs.query({}),
      ])
    : [null, []]
  const ours =
    current !== undefined &&
    lease?.control === current.control &&
    lease.tab === current.tab &&
    (await allowed()) &&
    belongs(
      origin,
      current,
      (frames ?? []).map((frame) => frame.url),
      tabs,
      Date.now(),
    )
  if (!ours) {
    // Someone else's request cannot go back to Chrome: it fails this once, and the proxy stays off for this control, so
    // trying again reaches Chrome.
    await refuse(kind, info.requestId)
    if (lease) lease.paused = true
    return settle(true)
  }
  const replaced = pending
  forget()
  if (replaced) void refuse(replaced.kind, replaced.id)
  const timer = setTimeout(() => answer(String(info.requestId)), answerMs)
  pending = { id: info.requestId, kind, timer }
  send({ type: "asked", id: String(info.requestId), tab: current.tab, origin, kind })
}

async function answer(id) {
  if (!pending || String(pending.id) !== id) return
  const { kind, id: requestId } = pending
  forget()
  await refuse(kind, requestId)
}

/** To approve at the Mac: the proxy off for this control and the tab in front, where the site can ask again. */
async function approve(id) {
  const tab = lease?.tab
  await answer(id)
  if (lease) lease.paused = true
  await settle()
  if (tab === undefined) return
  const found = await chrome.tabs.update(tab, { active: true }).catch(() => undefined)
  if (found) await chrome.windows.update(found.windowId, { focused: true, state: "normal" }).catch(() => undefined)
}

function heard(message) {
  if (message.type === "lease") {
    const same = lease?.tab === message.tab && lease.control === message.control
    lease = {
      tab: message.tab,
      control: message.control,
      until: Date.now() + message.ms,
      touchedAt: Date.now() - message.touched,
      paused: same && lease.paused,
    }
    return settle()
  }
  if (message.type === "release") {
    lease = undefined
    return settle()
  }
  if (message.type === "decline") return answer(message.id)
  if (message.type === "approve") return approve(message.id)
}

/** One connection to the MyAgents server of this Mac. Without it nothing is controlled, and the proxy goes off. */
async function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return
  const { port } = await fetch(chrome.runtime.getURL("config.json")).then((response) => response.json())
  if (socket && socket.readyState <= WebSocket.OPEN) return
  const opened = new WebSocket(`ws://127.0.0.1:${port}/companion`)
  socket = opened
  opened.onmessage = (event) => void heard(JSON.parse(event.data))
  opened.onclose = () => {
    if (socket !== opened) return
    socket = undefined
    lease = undefined
    void settle()
    // While this worker lives; later the alarm tries.
    setTimeout(connect, 3_000)
  }
}

proxy.onGetRequest.addListener((info) => void asked("get", info))
proxy.onCreateRequest.addListener((info) => void asked("create", info))
// Nobody approves a passkey from MyAgents, but sites that find no authenticator hide their passkey button instead of
// asking: saying there is one keeps the page as Alexandre knows it.
proxy.onIsUvpaaRequest.addListener(
  (info) => void proxy.completeIsUvpaaRequest({ requestId: info.requestId, isUvpaa: true }),
)
proxy.onRequestCanceled.addListener((requestId) => pending?.id === requestId && forget())
chrome.windows.onFocusChanged.addListener(() => void settle())
chrome.idle.setDetectionInterval(30)
chrome.idle.onStateChanged.addListener(() => void settle())
// Chrome stops an idle worker: the alarm brings it back to look for the server, and to end a lease nobody renewed.
chrome.alarms.create("connect", { periodInMinutes: 0.5 })
const wake = () => {
  void settle()
  void connect()
}
chrome.alarms.onAlarm.addListener(wake)
chrome.runtime.onStartup.addListener(wake)
chrome.runtime.onInstalled.addListener(wake)
void settle(true)
void connect()

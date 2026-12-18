# Apple Watch app and gateway (`custom.watch`) — contract v1

A native watchOS app for Alexandre's Apple Watch Ultra 3 that works **without the iPhone nearby**: a complication,
a dashboard of agent sessions, answering pending requests, and a realtime voice conversation (GPT Live) with the
Sessão mestra. This document is the contract between the backend (`packages/plugin-app-custom/src/watch`) and the
watch/iOS side (MyAgents repository, `~/Dev/MyAgents`). Both implement exactly what is written here; neither changes it alone.

Approved references in `.agent-artifacts/watch/` (not versioned): complication `opcao-1-anel-estados.png`, screens
`app-1-painel.png` (dashboard), `app-2-voz-mestra.png` (voice), `app-3-responder-pergunta.png` (answer).

The proof of concept of 2026-10-27 established the voice path on the physical watch, over cellular, without the
iPhone: **CallKit** unlocks low-level networking (an `AVAudioSession` alone gets `ENETDOWN`, TN3135), the
**OpenClaw watch WebRTC engine** (MIT, `str0m`) carries Opus over UDP directly to OpenAI, and the call is created
through a server that also attaches the GPT Live **sideband**. Spike code, logs and the NAT64/port fix:
`$TMPDIR/opencode/watch-spike-snapshot/` (read it; do not copy its secrets).

## Topology

```text
Watch ──HTTPS──▶ watch-mac.alexandrem.com.br (Cloudflare Access, service token)
                  └▶ cloudflared (Mac tunnel) ──▶ http://host.docker.internal:4192 ──▶ watch gateway (Mac's plugin)
Watch ──HTTPS──▶ watch-linux.alexandrem.com.br (same Access policy, path ^/watch/v1/ only)
                  └▶ cloudflared (Swarm tunnel) ──▶ http://opencode-svc:4192 ──────▶ watch gateway (Linux BRS's plugin)
                     each gateway ├▶ its server's live-activity state, requests, sessions
                                  └▶ llm-proxy: GPT Live call + sideband
Watch ══UDP (Opus, DTLS/ICE-lite)══▶ OpenAI GPT Live  (media never crosses a server)
```

- Every server runs its own gateway, **one listener per server process** (same process-global hub pattern as
  `custom.live-activity`), on `${OPENCODE_WATCH_GATEWAY_HOSTNAME:-127.0.0.1}:${OPENCODE_WATCH_GATEWAY_PORT:-4192}`.
  It is not the OpenCode API: it exposes only the allowlisted routes below, so a public hostname never reaches
  shell, files or arbitrary sessions. The Mac keeps the defaults (loopback, reached by its own tunnel through
  `host.docker.internal`); the Linux BRS container sets `OPENCODE_WATCH_GATEWAY_HOSTNAME=0.0.0.0`, since the Swarm's
  cloudflared is another container on the `public` network.
- `OPENCODE_WATCH_GATEWAY_URL` is the public address `pair` hands the watch, default `https://watch-mac.alexandrem.com.br`
  (the Mac). Every other server with a gateway sets its own (Linux BRS: `https://watch-linux.alexandrem.com.br`); a
  server that leaves the default sends the watch to the Mac's gateway, which does not know its token (401).
- **Several servers (rev. 2026-11-15):** the watch is paired with **every** server saved in the iPhone app, as many
  pairings, and works like Sessões' "Todos": it reads each server's `/state`, joins them on the watch (each row tagged
  with its server) and opens and answers a request on that request's own gateway. Nothing crosses between servers,
  so there is no hub in the way and no delay. Voice calls the Sessão mestra of the hub (`custom.instance` `hub: true`,
  the Linux BRS), else the first paired server.
- The Cloudflare side: `core-infra/cloudflare-one/watch-mac-cloudflare-manifest.json` (Mac) and
  `watch-linux-cloudflare-manifest.json` (Linux BRS, the same `opencode-watch` service token). The service
  token (`{clientId, clientSecret}`) comes from `OPENCODE_WATCH_ACCESS_JSON`, which the server keeps in its private
  environment from MyCredentials (`opencode/watch/cf-access-service-token.json`, `manual.json` `mycred`), or else from the fallback
  file `~/.config/opencode/watch/cf-access-service-token.json` (0600). Every watch
  request sends `CF-Access-Client-Id`, `CF-Access-Client-Secret` and a non-default `User-Agent: OpenCodeWatch/<v>`
  (Cloudflare blocks some default agents with error 1010).
- Before the gateway can bind 4192, the spike relay (tmux `watch-spike-relay`) must be stopped. Development and
  tests use another port and a sandbox; never bind 4192 from a sandbox.

## Pairing and authentication

1. The iPhone app (connected through WARP as today) calls RPC `custom.watch` → `pair({ deviceName })` **on every saved
   server**.
2. The backend creates a **watch device token** (random 32 bytes, base64url), stores only its SHA-256 with
   `{deviceID, name, createdAt, lastSeenAt}` in plugin storage, and returns:
   `{ deviceID, deviceToken, gatewayURL: OPENCODE_WATCH_GATEWAY_URL, access: { clientId, clientSecret },
voice: { voiceID } }` (`voiceID` defaults to `rio`; the iPhone overrides it with its local voice preference).
3. The iPhone checks each pairing with `GET /watch/v1/ping` on the gateway it names before sending it: a server whose
   gateway rejects its own token (it is not published, or it names another server's) has that pairing revoked and is
   reported in Você → Apple Watch instead of reaching the watch. It sends every pairing that answered, each with its
   server (`{ id, name, hub }`, the app's saved server), as one set over WatchConnectivity (`transferUserInfo`, plus
   `updateApplicationContext` for re-sync). The watch stores the set in its Keychain. The iPhone keeps nothing.
4. Every gateway request carries `Authorization: Bearer <deviceToken>` in addition to the Access headers. Unknown,
   revoked or malformed tokens get `401` with no detail; the watch then drops that server's pairing only.
5. `custom.watch` → `devices()` returns `{ devices: [{ deviceID, name, createdAt, lastSeenAt? }] }`, `lastSeenAt`
   absent until the watch first calls the gateway (rev. 2026-11-15: it used to repeat `createdAt`, which made a
   pairing that never arrived look used); `revoke({ deviceID })` removes one. The iOS app shows them per server in
   Você → Apple Watch with "Parear Apple Watch" and "Remover".
6. `custom.watch` → `stats()` (diagnostics, rev. 2026-10-29) returns in-memory counters since the server started:
   `{ at, devices: [{ deviceID, day: Usage, hours: [{ hour } & Usage] }] }`, `day` summing the last 24 hours and
   `hours` listing those with activity, newest first. `Usage = { state: { app, background, widget, unknown },
pushes: { urgent, coalesced, failed }, capped }`: `/state` reads by reader (each `widget` read is one complication
   reload, which WidgetKit budgets), WidgetKit pushes sent by reason, failed pushes, and how often a push waited for
   the daily cap.

## Gateway HTTP API (`/watch/v1`)

JSON bodies, camelCase, times in **epoch milliseconds**, optional fields omitted. Errors:
`{ "error": { "code": string, "message": string (pt-BR, short) } }` with a meaningful status. Rate limit per device:
60 requests/minute outside an active call (voice heartbeats exempt) → `429`.

| Method | Path                                               | Body                                                              | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | -------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/watch/v1/ping`                                   | —                                                                 | `{ ok: true, server: string, version: string }`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| GET    | `/watch/v1/state`                                  | — (header `X-Watch-Client: app \| background \| widget`)          | `{ state: AgentsState \| null, host: string }` — the same `AgentsState` as the Live Activity contract (`docs/live-activity.md`, schema and rollup rules), from the same hub, **plus `requestID` on every `attention` item** but `browser` ones (rev. 2026-11-07: a handoff is done in the browser); a working row with a Progresso carries `progress.unit: "todos"` and `current` (rev. 2026-10-30, [progress.md](progress.md)), which the Painel shows as `Agora: …` (the oldest pending request of that kind for that session; watch-only, never in APNs payloads) |
| GET    | `/watch/v1/requests/:requestID`                    | —                                                                 | `WatchRequest` (below), `404` when no longer pending                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| POST   | `/watch/v1/requests/:requestID/reply`              | `WatchReply`                                                      | `{ ok: true }`, `409` when already answered                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| POST   | `/watch/v1/widget-token`                           | `{ token: string (hex), environment: "sandbox" \| "production" }` | `{ ok: true }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| POST   | `/watch/v1/voice/calls`                            | `{ sdp: string, voiceID?: string }`                               | `{ callID, sdp, leaseSeconds }`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| POST   | `/watch/v1/voice/calls/:callID/heartbeat`          | `{ sent: number, received: number }`                              | `{ ok: true }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/watch/v1/voice/calls/:callID/events?after=<seq>` | —                                                                 | long-poll ≤ 25 s: `{ events: VoiceEvent[], next: number, ended: boolean }`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| DELETE | `/watch/v1/voice/calls/:callID`                    | —                                                                 | `{ ok: true }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| POST   | `/watch/v1/diagnostics`                            | `{ events: object[] ≤ 50 }`                                       | `{ ok: true }` — logged with the device ID, secrets redacted                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**Dashboard lists (rev. 2026-11-05).** `/state` is an authenticated HTTP read, not an ActivityKit push: it returns
every relevant root session, pending request and attention item in `sessions`, `attention` and `needs`, in the same
priority order, without a four-row or twenty-row cap. The existing watch app already decodes and scrolls these
arrays, so this needs a server/plugin update, not a new watch build. The Live Activity snapshot and APNs payload
remain compact (4 session rows, at most 3 attention/needs rows, and the existing 4096-byte fitting). Complication
drawing, push keys, rate limits and refresh intervals are unchanged. Reading the dashboard also keeps the full lists
in its shared offline cache.

```ts
WatchRequest =
  | { kind: "question", requestID, sessionID, title, project, since,
      questions: { id: string, text: string, options: { id: string, label: string, recommended?: boolean }[],
                   multiple: boolean, allowText: boolean }[] }
  | { kind: "permission", requestID, sessionID, title, project, since,
      action: string, resources: string[], summary: string /* e.g. "bash · bun test --filter oauth" */ }

WatchReply =
  | { kind: "question", answers: { questionID: string, optionIDs?: string[], text?: string }[] }
  | { kind: "permission", decision: "once" | "always" | "reject" }

VoiceEvent = { seq: number, at: number } & (
  | { type: "status", status: "connecting" | "live" | "ended", reason?: string }
  | { type: "caption", role: "user" | "assistant", text: string, final: boolean }
  | { type: "master", state: "running" | "idle", text: string }   // Sessão mestra progress line
  | { type: "error", code: string, message: string })
```

- Questions map from the session form schema; the backend owns that mapping and only offers what the watch can
  render (choice fields, with optional free text). Unsupported forms return `kind: "question"` with an empty
  `questions` array and the watch offers "Abrir no iPhone".
- Request IDs, session IDs and project names come only from pending requests and the hub; the gateway never
  accepts an arbitrary session or directory from the watch.

## Voice

**Signaling (backend).** `POST /voice/calls` reserves the llm-proxy lease (`/_gpt-live/sessions/{uuid}`), creates
the call with `POST /backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas` and the iPhone's headers
(see the MyAgents `docs/voice.md`, "Contrato privado do llm-proxy"), returns the answer SDP, and attaches the
sideband (`/v1/live` through the llm-proxy). The watch offer is audio-only Opus with no data channel and no local
candidates; the answer must be ICE-lite with UDP candidates, otherwise `502 {code:"unsupported_answer"}`. The
route's names (paths, headers, the creation's body, sideband events and commands) live in `src/watch/protocol.ts`;
the table "Rota do Codex e API oficial" in
[MyAgents `docs/voice.md`](https://github.com/alexandrereyes/MyAgents/blob/main/docs/voice.md#rota-do-codex-e-api-oficial) maps each to OpenAI's
official Live API, on both platforms, for a later move.

- **Session config is built by the backend**, equivalent to the iPhone's (`OpenCodeKit/Voice.swift`): model,
  `voiceID`, the same pt-BR instructions, and `initial_items` from voice memory (`custom.voice`, scope `global`).
  Both Watch and iPhone fetch `custom.voice/instructions` for each call. It rereads `voice.md` from the global
  config directory (`OPENCODE_CONFIG_DIR`, otherwise `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`).
  Edits apply to the next call without restarting; absent files use `src/voice/voice.md` bundled with the plugin.
  Empty or unreadable files fail call creation before reserving a proxy lease.
- **Lease and liveness:** the backend renews the lease every 5 s **only while heartbeats arrive** (the watch sends
  one every 5 s). No heartbeat for 15 s, a `DELETE`, a sideband close or the 30-minute cap ends the call: close the
  sideband, `DELETE` the lease, emit `status: ended`. One active call per device; a new call ends the previous.
- **Captions:** sideband transcript events become `caption` events (merge deltas; `final` at turn end).
- **Delegation (server-side):** the backend handles GPT Live delegation on the sideband with the same behaviour as
  the iPhone's `VoiceMaster` (`OpenCode/Voice/VoiceMaster.swift`): `delegation.created` → ensure the Sessão mestra
  (`custom.master`) and send the task to it (steer by default, queue when asked), stream its progress back with
  `delegation.context.append` (≤ 500 UTF-8 bytes per part) and as `master` events. The admission confirmation, tool
  activity and tool or step failures are never spoken (GPT Live acknowledges the request itself, and spoke "já
  encaminhei" for every admission): besides the `master` event they go as quiet state (`channel: commentary`, rev.
  2026-11-02); the Mestra's text updates, blockers and results go to be spoken (`channel: speakable`). Turns are
  appended to voice memory (`custom.voice.append`) so the watch and the iPhone share one memory. First verify on the
  Mac, with one short call, which `session.delegation` setting makes `delegation.created` arrive on the sideband and
  whether appends sent there are accepted; record the result in "Backend implementation notes".

**Media (watch).** Exactly the proven path: CallKit outgoing call (`CXStartCallAction`; no `contactIdentifier`), then,
after `provider(_:didActivate:)`, the duplex audio and the UDP flows (one per remote, system-chosen interface and
port, ICE sees the original IPv4 pair, sockets carry the bytes; see the spike fix), Opus 48 kHz 20 ms. Wrist-down
operation must keep the call. Ending the call from the system call UI ends it on the gateway.

## Complication and widget push

- **Two complications (rev. 2026-11-01)**, both in `accessoryCircular`, `accessoryCorner` and `accessoryRectangular`.
  Alexandre adds either from the face's complication gallery; nothing places them for him. Approved mock:
  `.agent-artifacts/watch-entry-points/complicacao-atencao-estados.png`.
  - **OpenCode** (kind `br.com.alexandrem.opencode.watch.agents`) shows only which kinds of priority attention wait,
    never how many: question (`counts.question > 0`, `questionmark.bubble.fill`, lavender `accent`), permission
    (`counts.permission > 0`, `hand.raised.fill`, amber `warning`), browse handoff (rev. 2026-11-07,
    `counts.browser > 0`, `safari.fill`, amber `warning`, `Navegador` / `Navegador aguardando`) and failure
    (`counts.failed > 0`, `exclamationmark.triangle.fill`, red `error`). Working sessions, unread answers, finished ones, Progresso and the
    totals are not on it; they stay in the Painel and the Live Activity, whose state rings are unchanged. With nothing
    waiting: the gray mascot inside a gray track. The circular and corner families show the first kind in the
    status precedence question > permission > browser > failed (the corner's curved label reads `Pergunta`, `Permissão`, `Erro`
    or `OpenCode`); the rectangular says `Pergunta esperando`, `Permissão pendente` or `Sessão com erro`, lists several
    as `Pergunta · Erro`, or reads `Nada para você`, beside the age of the state. The symbol's shape, the words and
    the accessibility label (`OpenCode: pergunta e erro`) tell the kinds apart, not only the color, which a tinted
    face drops. Tap: the Painel (`widgetURL` `br.com.alexandrem.opencode.watch://painel`). Until 2026-11-01 every
    family drew the state ring with `N para você`, which needed a push for every count.
  - **Falar** (kind `br.com.alexandrem.opencode.watch.voice`): a static microphone (`Falar`, `Falar com a mestra`).
    It reads no state, has no push handler and its one timeline entry never expires (`.never`), so it never
    reloads. Tap: `…watch://voz`, which opens Voz and starts a call on the watch (see "Watch app", Launch).
  - Touch and hold belongs to the system (it edits the face): a complication runs no code when touched, and on the
    watch it takes no buttons or gestures of its own, so there is no long press to start voice.
- Data: the attention complication's timeline reads `/watch/v1/state` (high-level `URLSession`, allowed in widget
  extensions) and caches the last good state in the shared Keychain group; it refreshes when the app runs, on WidgetKit
  push, on the app's background refresh, and on its own timeline (rev. 2026-10-29: every 60 minutes, as a fallback).
- **Budget (rev. 2026-10-29).** WidgetKit counts every reload of the complication outside the foreground app,
  pushed, scheduled or requested by a background app, against one daily budget: Apple quotes 40 to 70 reloads a
  day for a widget that is looked at often. On 2026-10-28 the server sent 150 pushes in about 20 hours (up to 18 an
  hour) on top of a 15-minute timeline, so WidgetKit ignored most of them and only opening the app updated the
  complication. The sources now split the budget:
  - **WidgetKit pushes only when the kinds change (rev. 2026-11-01):** the server's key is
    `{ question, permission, browser, failed }` as booleans (`browser` rev. 2026-11-07) (`widget.ts` `key`, mirrored by `WatchComplicationKey`). A kind
    appearing or clearing pushes, including the return to nothing when it was resolved on another device, so the
    alert also leaves the wrist. At once, `apns-priority` 10 (APNs may hold priority 5 and deliver it in bursts;
    Apple's widget push example omits the header, which means 10), at most **one a minute** per device: changes
    inside that minute go out as one push with the kinds at its end, or as none when they end where the watch already
    is. More of the same kind, work, unread answers, finished sessions, Progresso, activity text and the totals never
    push. Before, urgent pushes followed every rise and every unread answer, and the other count changes went folded
    every 30 minutes: about 40 pushes in the 18 hours from 20:00 UTC on 31/10.
  - **Daily cap:** at most **50 pushes per device in any 24 hours**. A held change goes out when a slot frees (the
    oldest push leaves the 24 hours); until then the watch's own refreshes cover it.
  - **Nothing for a state the watch already has:** every `/state` read (app, background refresh or widget) tells the
    server what the watch cached, and pushes compare against that, not against the last push.
  - **Watch side:** the background refresh (about every 30 minutes) fetches the state into the cache and reloads the
    complication only when the kinds changed; the timeline policy is 60 minutes; the app in front reloads freely
    (not budgeted). "Falar" never reloads.
  - **No sync guarantee:** WidgetKit budgets pushes and delivers them opportunistically. An alert resolved on another
    device stays on the wrist until the clearing push is processed, the next background refresh or timeline reload,
    or until the app opens: the Painel reads the state at once and reloads the complication, which in front costs no
    budget. A kind not yet drawn is covered by the Live Activity in the Smart Stack and the iPhone notification.
- **Rollout (rev. 2026-11-01):** first the TestFlight build with the new complications installed on the watch, then
  the server. Neither the widget token registration nor `/state` says which complication a build draws
  (`User-Agent: OpenCodeWatch/<v>` carries the marketing version, `0.1.0` in every build), so the server cannot keep
  the old rules for older builds: an older complication with counts would get only the attention pushes and its
  numbers would lag further. A new build talking to an older server only gets pushes it does not need.
- **Data age (rev. 2026-10-29):** the rectangular attention complication and the Painel show how old the state is:
  `agora` during its first minute, then the live relative text (`há 3 min.`), from the cache's fetch time. The
  circular and corner families have no room for it.
- **WidgetKit push (backend):** APNs `apns-push-type: widgets`, topic
  `br.com.alexandrem.opencode.watchkitapp.push-type.widgets`, priority 10, body `{"aps":{"content-changed":true}}`,
  reusing the existing APNs key (`OPENCODE_APNS_KEY_*`), following the rules above.

## Watch app (screens)

All copy pt-BR, theme colors from `openchamber-dark` (no theme picker on the watch).

1. **Painel** (root, `app-1-painel.png`): the state ring (rev. 2026-10-30) with `N para você`; rows from
   `attention` first (lavender question, amber permission), then `sessions` (status colors as in the Live Activity);
   a Liquid Glass microphone button bottom-right starts voice. Pull to refresh; refresh every 10 s while visible.
   Session rows have no navigation in v1 (no chevron); only attention rows open Responder. The list takes the
   whole screen and the microphone floats over its bottom trailing corner (rev. 2026-10-30); the list's end leaves
   room for it, so it never hides the last row. Offline/unpaired states: "Abra o OpenCode no iPhone para parear" / "Mac indisponível" with the last update time.
2. **Responder** (`app-3-responder-pergunta.png`): opens from an attention row; question text, one large button per
   option (recommended first, orange), "Responder por voz" dictation for `allowText`; permissions show the summary
   and Negar / Permitir uma vez / Sempre permitir. Success returns to the dashboard with haptic feedback.
3. **Voz** (`app-2-voz-mestra.png`): CallKit call; mascot with live audio levels, `Sessão mestra` status line from
   `master` events, the last two captions, timer, Mute and End buttons; errors in pt-BR with a retry. A call the
   service or the server ended shows `Encerrada` and why (rev. 2026-10-31), with the same retry.
4. **Launch (rev. 2026-11-01).** The attention complication and the agents Live Activity in the Smart Stack open the
   Painel (closing Responder); "Falar" opens Voz and starts a call, the same start as "Tentar de novo", or returns
   to the call in progress without starting another; with no pairing it opens the Painel. No launch interrupts a
   call: while one is connecting or live, or still shows why it ended, the Painel waits behind it. The Painel
   refreshes as the app comes to the front.
   - The watch app declares `WKSupportsLiveActivityLaunchAttributeTypes = ["AgentsActivityAttributes"]` (watchOS
     11.1+): tapping that Live Activity in the Smart Stack launches the watch app instead of showing the card full
     screen with "open on iPhone". The voice Live Activity (`VoiceActivityAttributes`) is not listed and keeps that
     behavior, as does any button inside a Live Activity, which runs on the iPhone (`LiveActivityIntent` is iOS-only).
     The card is one tap target: there is no row or microphone of its own on the watch, and no session view to open.
   - Apple documents only that the launch names the Live Activity as its reason (`NSUserActivityTypeLiveActivity`);
     the card's iPhone `widgetURL` may also arrive. The watch treats both, and any URL other than `…watch://voz`, as
     the Painel, and posts each external launch to `/watch/v1/diagnostics` as `{ type: "launch", source, target,
     action }` (`source`: `url <scheme>://<host>`, `live-activity` or `widget`), so the server log shows what the
     system delivered. Only the physical watch confirms it; the mirrored launch was not exercised in the simulator.

## Packaging (iOS side)

- watchOS app target **`OpenCodeWatch`**, bundle `br.com.alexandrem.opencode.watchkitapp`, embedded in the iOS app
  (shipped by the same `script/testflight.sh` upload), `WKRunsIndependentlyOfCompanionApp = YES`, deployment target
  watchOS 27, background modes `audio` and `voip`. Shared state between the watch app and its widget uses the
  **Keychain access group** `ERRYZ68LX5.br.com.alexandrem.opencode.watch` (rev. 2026-10-27: the App Store Connect API
  key cannot create App Groups; switch to an App Group only if one is created in the portal).
- Widget extension `br.com.alexandrem.opencode.watchkitapp.widgets` for the complications.
- WebRTC engine: vendor `apps/shared/OpenClawWatchRTC` (+ the spike's transport/audio Swift with its fixes) under
  MyAgents `Vendor/OpenClawWatchRTC/` with the MIT notices of OpenClaw and str0m. Build the static
  library with a **private pinned toolchain** in `~/.local/share/opencode-ios/rust` (setup script in
  MyAgents `script/`), never a global Rust install; the Xcode build phase reuses a fingerprinted cache.
- Shared Swift that has no UI goes to `OpenCodeKit` when it compiles for watchOS; otherwise to a watch-only folder.

## Out of scope for v1

Session transcripts and composing arbitrary prompts on the watch (voice covers it), multiple servers, the watch
Live Activity card (already shipped), and moving the iPhone voice to server-side delegation.

## Change control

Disagreements or gaps go to the coordinator; until resolved, implement the contract as written.

## Backend implementation notes

Code: `src/watch/` (`rpc.ts` RPC and wire types, `devices.ts` pairing and tokens, `gateway.ts` listener, routes,
authentication and rate limit, `requests.ts` form/permission mapping, `voice.ts` GPT Live calls, `protocol.ts` GPT
Live's wire on the Codex route, `delegation.ts` Sessão mestra delegation, `widget.ts` WidgetKit pushes, `index.ts`
wiring). Tests: `test/watch.test.ts`, plus the
widget push type in `test/live-activity-apns.test.ts`.

**One gateway per process.** The plugin module is evaluated again for every Location, so the gateway lives in the
global slot `globalThis.opencodeCustomWatchGateway`, like the Live Activity hub: the first instance starts it, the
last one to leave stops it (listener, calls, pushes). Requests use the oldest attached instance's context. The
listener binds `${OPENCODE_WATCH_GATEWAY_HOSTNAME:-127.0.0.1}:${OPENCODE_WATCH_GATEWAY_PORT:-4192}` (the log says
`Watch gateway listening` with both); a busy port logs one warning and is retried every
30 s without failing the plugin. `custom-sandbox.ts` sets the variable from `--watch-port` (default `0`, any free
port) and refuses 4192.

**Pairing and authentication.** `pair` creates `watch_<random>` and a 32-byte base64url token; storage
(`watch:devices`) keeps its SHA-256, `createdAt`, `lastSeenAt` (written at most once a minute; absent from storage
and from `devices()` until the watch first calls the gateway) and the widget token. `gatewayURL` is
`OPENCODE_WATCH_GATEWAY_URL` (trailing slashes removed), read at each `pair`.
`access` is read at each `pair` from `OPENCODE_WATCH_ACCESS_JSON`, else from
`~/.config/opencode/watch/cf-access-service-token.json`; the log says `Watch Cloudflare Access token read` with its
`source`. With neither, or with content that is not `{clientId, clientSecret}`, `pair` fails with `operation_failed`
and a message naming the variable and the file, never their content. `revoke` also ends the device's call. Any path outside `/watch/v1/` and any unknown
route is `404`; authentication runs before routing inside `/watch/v1/`, so an unpaired caller only ever sees `401`.
Rate limit: 60 requests in a sliding minute per device; heartbeats never count and nothing counts while the device
has an active call. Logs carry device IDs, statuses and reasons, never tokens, SDP or transcripts; diagnostics are
logged with keys such as token, secret, password, key or SDP masked and strings clipped to 500 characters.

**State.** `/state` is the hub's `snapshot` state; the hub also returns, per attention session, the oldest pending
request of that kind across the family, and the gateway adds it as `requestID` to the `attention` items of this
response only.

**Requests.** Only questions (forms of kind `question` or `websearch.provider`) and permissions whose owner, walked up
`parentID`, reaches a nonarchived top-level session are reachable; `sessionID`, `title` and `project` are that
session's. Fields: `string` (no `format`/`pattern`) → single choice, `allowText` when it has no options or
`custom`; `multiselect` → multiple choice; `boolean` → `Sim`/`Não` (`true`/`false`). Hidden fields are skipped. Any
other field, or any `when` condition, makes the form unsupported (`questions: []`; replying is `400
unsupported_form`). Option `id` is the form value; a trailing `(Recommended)`/`(Recomendado)` becomes
`recommended: true` and leaves the label. Replies must use offered options or allowed text (`400 invalid_answer`);
a request that is no longer pending is `409` (the backend cannot tell answered from unknown IDs).

**Voice.** `leaseSeconds` in the call response is the liveness window, 30: the call ends when no heartbeat
arrived for 30 s, checked at each 5 s renewal tick (renewals stop with the heartbeats). It was 15 s until 31/10: the
watch sends the next heartbeat 5 s after the previous one settles, with an 8 s timeout, so a single stuck heartbeat
could end a call whose audio was fine. The llm-proxy lease is renewed with the iPhone's rules: 408, 429, any 5xx or
network errors are retried until the confirmed lease (minus 10 s) runs out; any other refusal ends the call. An
upstream `error` (other than moderation, below) is passed to the watch as `voice_error`; it does not end the call,
which ends when the service closes the session or the sideband (`session_closed`, `sideband_closed`). Ending the call
sends `session.close` and waits for the sideband to close (at most 4 s), except after the service's own
`session.closed` (rev. 2026-11-02): then it only waits for the socket. The offer must be SDP with `m=audio` and Opus
48 kHz (`400 invalid_offer`); the answer needs `a=ice-lite` and a UDP candidate (`502 unsupported_answer`). Voice IDs
fall back to `rio` then `cove` only on an explicit voice rejection, as on the iPhone. `initial_items` come from
`custom.voice.context` (2 s budget; without it the call starts without memory): summary and master state as labelled
`developer` messages (rev. 2026-11-02; accepted and used by the route, as the iPhone's), turns as `user`/`assistant`
with the interruption annotation. Captions accumulate `input_transcript.added` /
`output_transcript.added` deltas per role (`final: false`); `turn.done` emits the canonical transcript with `final:
true`, appends it to memory as `<callID>:<turnID>` and clears that role's caption. When the call ends, a caption
still open (nothing arrives after `session.close`, and the user's `turn.done` waits for the assistant's next turn)
goes to memory through the memory lane as an interrupted `<callID>:partial-assistant` / `<callID>:partial-user` turn,
the assistant's first, unless moderation cleared the call; `custom.voice.end` runs after it. An ended call's
events stay readable for 60 s. A new call ends the device's previous one (`reason: "replaced"`). Other end reasons:
`client_end`, `heartbeat_timeout`, `lease_refused`, `lease_lost`, `max_duration`, `session_closed`,
`sideband_closed`, `shutdown`, and `session_refused` (an `error` before `session.started`: the service refused a
session whose creation it had answered 201, so the call ends at once instead of staying in `connecting`). The watch shows every reason but its own `client_end` and `replaced` as a notice
(`WatchVoiceEnd`, for example "A conversa foi encerrada pelo serviço de voz." for `sideband_closed`) with Fechar and
Tentar de novo, and reports it in its diagnostics as `voice.failed` with `stage: ended`. When the media ends first
(`sessionEnded`), it waits 3 s for that reason before showing the generic service notice.

**Moderation (rev. 2026-11-01, 2026-11-02).** An upstream `error` whose structured `type` or `code` is
`content_filter` (never its message) only marks the call as pending moderation, with its time and `type/code`: OpenAI's
live conversations guide says some moderations end the session and others only cut the current speech. It is the
fatal kind when the session ends within 5 s (`limits.moderationMs`, the iPhone's window): `session.closed` (any
reason) or the sideband closing. A `session.closed` whose `reason` mentions content or moderation (`closedByModeration`,
the iPhone's rule; OpenAI documents `content`) is fatal without an error. Past the window the call goes on with its
memory, logged as `Watch call moderation was not fatal`, and a later close is an ordinary end. A fatal moderation stops
the call's reader: later events, turns and requests not yet admitted are dropped, and open captions are not kept. Off
the reader, an admission already in flight finishes (its late-reply window opens before the reset takes it); then a
call that started with memory calls `custom.voice.reset` and ends as `context_reset`, and one that started empty ends
as `moderation` without clearing again. Turns and requests received between the error and the end of the session go on
as usual (the reset drops those turns). Watch turns carry the time they were received, so a memory lane that runs
after the reset cannot bring them back. The watch shows "Limpou o contexto…" (or the moderation notice) with Fechar
and Tentar de novo; its retry is a new, empty call. The watch does not reconnect by itself: that would need a new offer
from its media engine, a separate flow.

**Voice diagnostics (rev. 2026-10-31, 2026-11-02).** Five log lines, never a transcript or speech; every service text goes
through `sanitize` (`src/voice/sanitize.ts`: control characters out, quoted spans over 32 characters as `"…"`,
whitespace collapsed, bounded), since an error message can quote the request it rejects. Every command the gateway
sends carries its own `event_id` (`oc_` and 16 hex digits; rev. 2026-11-02, fourth wave): the route accepts one on any
command and returns it only in an `error` about that command, as `error.event_id`. The call keeps the newest 64
(`limits.commands`) with their type, time and purpose (`narration`, `status`, `close`).

- `Watch call session started` (fourth wave): `call`, `remoteID` (the last segment of the creation's `Location`), and
  `session.started`'s `sessionID` (`session.id`, the same ID on 02/11) and `expiresAt` (epoch seconds: the creation
  plus 2 h), when readable.
- `Watch call upstream error`: `call`, then the error's `type`, `code`, `param` (120) and `message` (240), read from
  `error.*` or else the event's top level (a string `error` is the message; empty or non-scalar values are left out);
  `clientEventID`, ours (`error.event_id`), and `serverEventID`, the event's own top-level `event_id`, kept apart
  (until the fourth wave one `eventID` took either); when `clientEventID` is one of the call's commands,
  `failedCommand` (its type), `failedPurpose` and `failedAgoMs`; then the correlation: `elapsedMs` since the call
  started, `lastSent` (the type of the last command this server sent on the sideband, or `none`) with `lastSentAgoMs`,
  and `recent`, the last 12 event types received.
- `Watch call sideband closed`: `call`, `by` (`local` when this server sent `session.close` first, `remote`
  otherwise), the WebSocket `code`, `reason` (120) and `clean`, `transportError: true` when the socket failed before
  closing, and the same correlation.
- `Watch call ended`: `deviceID`, `call`, `reason`, `released` (the lease `DELETE` status) and `elapsedMs`; after a
  `session.closed` read before it, `closedReason` (its `reason`, sanitized, 64) and `audioDurationMs`
  (`usage.audio_duration_ms`).
- `Watch call moderation was not fatal`: `call`, the moderation's `code` and the same correlation, when the session
  outlived the moderation window.

**Reader lanes and warm-up (rev. 2026-10-31).** The sideband reader never waits: memory appends go to a memory
lane and delegation admissions (where a cold Mestra took ~6 s to wake its Location) to a delegation lane. Each lane
runs its jobs one after another, in arrival order, in the gateway scope; the reader drops repeated item IDs before
building the request (`call.delegated`).
An error or a close is therefore read and logged the moment it arrives. When a call ends, it waits for the delegation
lane (at most 20 s), so a request it received reaches the Mestra, and for the memory lane (at most 2 s) before
`custom.voice.end`. At the start of a call the server warms the current Mestra (`warmMaster`): it reads the pointer,
skips a missing or archived session and lists the MCP servers of the session's Location, which boots that Location
(kept for the server's life) without creating, changing or prompting a session.

**Delegation.** Like `VoiceMaster`: `custom.master.ensure` with `voice: true` (the Mestra's voice-call note, removed by
the call's memory `end`), one replacement ensure when the prompt fails, prompt
text only, duplicate delegation IDs ignored. Progress
lines are the iPhone's pt-BR texts (tool names from `session.tool.input.started`, Code Mode `toolCalls`, text,
failures, pending requests). Only text updates (`Atualização: …`), pending requests, results and execution failures
are spoken, at most one every 5 s keeping only the latest; results and failures skip the wait. Since the fourth wave
(rev. 2026-11-02) every spoken line also waits until neither Alexandre nor GPT Live is speaking (`output.quietAt`, as
the iPhone narrates only while GPT Live listens and Alexandre is silent): progress stays a latest-value box, and a
result or failure drops the progress waiting and always goes out, on its own item, once the speaking ends.

**Request built by the gateway (rev. 2026-11-02, third wave).** On this route the text of `delegation.created` is the
literal transcript of the user turn that delegated (the `turn.done` its `user_bidi_turn_id` names, recognition errors
included): GPT Live writes no request, and the JSON the prompt used to describe never came. As OpenAI's guide for
client delegations says, the app builds the backend request from the transcripts. The call keeps, in memory only
(never in voice memory), the completed turns (`turn.done` of both roles) since the previous delegation (`hear`), and
the prompt is `masterRequest`, the iPhone's `VoiceRequestContext`: the speech, then, when other turns were heard, a
blank line, "Conversa por voz desde o pedido anterior (transcrição, pode ter erros):" and `Alexandre: …`/`Voz: …`
lines, the newest, at most `limits.contextTurns` (6) and `limits.contextChars` (1,200; a newest turn that alone
exceeds it goes by its end after "…"). Each turn goes once, and only an admitted item takes them: a repeated
`delegation.created` (same `item.id`) is dropped before the request is built, and the reader ignores everything once
the call is moderated, so neither empties the context of the next request. The delegating turn, whose `turn.done`
arrives after the delegation, is recognized by `user_bidi_turn_id` (or, without IDs, by its words) and is never
context.

- **No text:** a delegation without readable text uses what Alexandre is saying (`captions.user`, since his last
  `turn.done`) or, failing that, his last completed turn. With neither, GPT Live hears "Não consegui ler esse pedido.
  Peça para Alexandre repetir." on that item (`unreadable`, once per item) and nothing reaches the Mestra; until this
  wave the gateway ignored such a delegation silently.
- **Queue:** `queue` when his words since the previous delegation (the completed user turns kept for the request,
  what he is saying and the speech) ask for it (`queues`, the iPhone's `VoiceQueueIntent`: "enfileira"/"enfileirar"/
  "enfileire", "coloca … na fila"/"põe … na fila" with at most two words between, "sem interromper", case and accents
  aside); otherwise `steer`. `parse` still reads `{"text":…,"delivery":"queue"}` if it ever comes.
- The watch has no screen: the shared `voice.md` no longer mentions one, and only the iPhone and Mac put their screen
  block in front of it.

**Quiet state (rev. 2026-11-02).** The admission, each tool's activity (`toolActivity`, the phrase after "A mestra
está") and the failures the Mestra recovers from also go to GPT Live as `output.note`: `delegation.context.append`
with `channel: commentary` on the current delegation item, the route's form of OpenAI's `session.thinking.append`
(it refuses that name). The text is a standing fact, not news (`statusNote`: "Estado do agente (para consulta; não é
novidade para anunciar): consultando os arquivos. Pedido em andamento, ainda sem resultado."), since on 02/11
neutral facts on `commentary` stayed quiet and "a etapa terminou" was spoken. It is the iPhone's
`VoiceMasterStatus`: a latest-value box apart from the spoken one, sent only when it changes, at most every
`limits.noteMs` (10 s), never while Alexandre or GPT Live is speaking (`output.quietAt`: 2 s after their last
transcript piece, GPT Live's ending at its `turn.done`), while a spoken line waits or within `limits.noteAfterSpeechMs`
(3 s) of one. A new delegation resets it; a result or failure drops what is waiting.

The result is the latest assistant text after the admitted prompt, read once the Mestra leaves the running set
(`session.execution.succeeded` can arrive while the drain still lists it; it is checked again every second, up to
15 times). It is spoken as `spoken(reply)`, the iPhone's `VoiceResult.spoken` (rev. 2026-11-02): display Markdown
removed (a fenced code block becomes "(há código na resposta; veja na conversa)", tables plain lines, links their
text) and cut to `limits.spokenChars` (1,500) at the last sentence or line end in its second half, followed by "O
restante da resposta está na conversa."; it keeps the start, where the voice note asks the Mestra to put the result.
Appends go to the latest delegation item in parts of at most 500 UTF-8 bytes; every line, spoken or quiet, is also a
`master` event (`running`, or `idle` for results and failures). Ending the call stops narration, never the Mestra; a reply that
arrives after the end reaches voice memory as described in `voice-session.md` (late Mestra replies).

**Sideband verification (2026-10-27, Mac, spike macOS client, audio-only offer without a data channel).**
`session.delegation = {type: "client"}`, the iPhone's setting, delivers `delegation.created` on the sideband
(`/v1/live/<call>`): `item.type: "delegation"`, `target: "client"`, `content[].input_text` with the request, plus
`handoff_id` and `user_bidi_turn_id`. A `delegation.context.append` sent on the sideband was acknowledged with
`delegation.context.appended` 0.26 s later and spoken. Of the two verification calls, the first (same setting, no
`initial_items`, transcripts not logged) got `turn.created` and no reply within 17 s, so the cause is unknown; the
second answered as above. A third call went through a sandbox gateway end to end: lease, 201 with ICE-lite/UDP,
`live`, delegation to the sandbox Mestra (`sessions_list`), four progress lines, both turns in voice memory, DELETE
and `ended`. That call did not receive the final result line, which led to the settle retry above.

**WidgetKit push.** Supported: `WidgetPushHandler` and `pushHandler(_:)` are available on watchOS 26.0+ in the
watchOS 27.0 SDK (Xcode), and Apple documents the `widgets` push type for "widgets and watch complications". The
watch posts its token to `/widget-token`; pushes use the APNs client of the Live Activity with type `widgets`, topic
`<OPENCODE_APNS_BUNDLE_ID>.watchkitapp.push-type.widgets`, priority 10, `apns-expiration` now + 15 min. They follow
the Live Activity `changed` events and `/state` reads (rev. 2026-10-29, `widget.ts`): per device the planner keeps
what the watch has (`known`, the kinds of attention from its last push or its last `/state` read, rev. 2026-11-01),
the time of the last push and the push times of the last 24 hours. The first state after start is only recorded.
Kinds equal to `known` send nothing; other kinds go once a minute has passed since the last push and while under 50
pushes in 24 hours, with the kinds current at that moment. Every push schedules a look 5 minutes later, so a failed
push (which neither counts nor changes `known`) is retried without a new change. An invalid token is dropped. The
memo and counters are in memory: a restart starts them over and records the current state as known. WidgetKit
still budgets these pushes, so the watch's background refresh and timeline remain. Only the attention complication
declares the push handler; "Falar" has none and nothing to reload.

**Diagnostics.** `/state` reads carry `X-Watch-Client` (`app` in front, `background` refresh, `widget` reload; older
builds send none and count as `unknown`). `stats.ts` keeps counters per device and hour (48 hours) and logs each
finished hour once, on the first count of the next one, as `Watch hourly usage` (`deviceID`, `hour`, the four
readers, `urgent`, `coalesced` (always 0 since 2026-11-01: every push is an attention change), `failed`, `capped`);
pushes are logged as `Watch widget push sent` with the `key` they carry, the
start of each wait for the cap as `Watch widget push capped`, and (rev. 2026-10-30) each `widget` and `background`
read as `Watch state read` (`deviceID`, `reader`), a few dozen a day, to line reloads up with the pushes. To check the budget: the daily `widget` reads
should stay within about 40–70, and pushes within the cap.

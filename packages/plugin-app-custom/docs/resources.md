# Session resources

The simulators and emulators the rig gives to agents and the browser tabs agents use, listed per session in the native
apps and viewed or controlled from them, also with the Mac locked. This document is the contract the plugin, the rig
and the apps share. Change it only compatibly (new optional fields, new kinds) and update this file with the change.

```text
app ──▶ proxy ─┬─▶ server (+ plugin)                    RPC custom.resources
               └─▶ 127.0.0.1:4179, the same process     /resources/<id>/…, authorized by tickets
server ─┬─ browse's relay on this machine               an agent's tabs in Alexandre's Chrome
        └─ rig status.json, `rig view <allocation>`     devices on the Mac and the Minis
```

## Decisions

- **One authority per source.** The rig is the only place that starts simulators and emulators, so it is the only one
  that says which exist, whose they are and when they end. Before, a hub per machine guessed all of that from the
  commands agents ran, `ps` and `adb`, and lost devices, mixed owners and showed what no longer existed. What is started
  outside the rig is not a resource.
- **Browsers are browse's.** The `playwright-cli` mirroring is gone: an agent that needs Alexandre uses browse and its
  handoff ([browse-handoff-remoto.md](browse-handoff-remoto.md)).
- **In the server's process.** The registry, control locks, tickets and streams live in the server, once per process
  and shared by every Location. The separate hub process existed to isolate device adapters that could crash; those now
  live in `rig view` processes. The lock check of every shell command became a read in memory.
- **Short way to a device, one authority over it.** A device next to Alexandre's own Mac does not have to cross to the
  hub and back to be seen ([Direct path](#direct-path)), but the hub still lists it and decides who controls it. Every
  failure of the short way falls back to the hub, so it can only make things faster.
- **The browser never depends on the rig.** Each source works alone: with the rig missing, stopped or broken, browse
  resources and handoffs behave the same.

## Configuration

| Variable                      | Meaning                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_RESOURCES_HUB_PORT` | Loopback port of `/resources/*`, 4179 by default; the proxy in front of the server forwards to it. `0`: any       |
| `OPENCODE_RESOURCES_RIG`      | `1` shows the rig's devices, `0` never does. Unset: only on the server declared the hub (`OPENCODE_HUB=1`)        |
| `RIG_HOME`                    | Where the rig server of this machine writes `status.json`, as for the rig itself                                 |

Only one server shows the rig's devices because there is one rig for every machine: two servers listing them would show
each device twice in the apps, which join the servers' lists.

A port already taken (a server that is still stopping, or a second one on the machine) never leaves resources
unserved: any free port is used, which tickets announce to clients of that machine. A server whose environment names
the port, as production's does, takes it as soon as it is free, since the proxy knows no other.

Agents' shells get `OPENCODE_INSTANCE_ID`, the identity of this server ([instance.md](instance.md)), next to
`OPENCODE_SESSION_ID`. The rig records both with a device, so a session of the Mac's server that uses a Mini's emulator
is still told apart from this server's sessions.

## Resource

| Field                                     | Meaning |
| ----------------------------------------- | ------- |
| `id`                                      | `rig:<allocation id>` or `chrome:browse:<owner>`; opaque to clients |
| `kind`                                    | `ios-simulator`, `android-emulator`, `chrome` (clients must tolerate unknown kinds) |
| `label`                                   | The rig's name for the device, or the page's host |
| `node`                                    | The rig's machine that runs the device (`mac`, `ms-01`…) |
| `purpose`                                 | A waiting handoff's message |
| `owner`, `previousOwner`                  | See [Owners](#owners) |
| `state`                                   | `user` (Alexandre controls it) › `agent` › `live` › `idle` ("Livre") › `stopped`. The rig's devices are `agent` while a batch runs on them, else `live`; a browser is `agent` while a call uses it and for 90 s after, `live` for 10 min, then `idle`, and `stopped` while browse's relay is away |
| `control`                                 | `{ holder: "user", since, expiresAt }` while Alexandre holds control |
| `capabilities`                            | `control: false` (a batch runs on the device: only watched); `navigation`, `tabs`, `focus` of browsers. `false` means refused; `focus` and `stop` are offered only when `true` |
| `live`                                    | `{ stream, input }`; no `stream` while a device boots |
| `meta`                                    | Per kind, tagged by `kind`: iOS `{ udid, name?, machine? }`; Android `{ avd?, serial?, consolePort?, machine? }`; Chrome `{ browse, cdp?, targetID?, url?, title? }` |
| `activity`                                | A browser's latest calls, newest first, at most 5 and 24 h old, never with their arguments |
| `handoff`, `machine`                      | Browsers only, see [browse-handoff-remoto.md](browse-handoff-remoto.md) |

`startedBy`, `test` and the owner sources `process` and `folder` come from older servers only.

## RPC `custom.resources`

All methods fail with `unavailable` `{ reason: "not_found" | "gone" | "unsupported" | "busy" | "hub" | "failed" }`.

| Method     | Input                                            | Output                                                                                       |
| ---------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `list`     | `{ sessionID? }` (root)                          | `{ resources }`, newest use first                                                            |
| `get`      | `{ id }`                                         | `Resource`                                                                                   |
| `snapshot` | `{ id, maxWidth? }`                              | `{ mime, data (base64), takenAt, width?, height? }`; reused for 1.5 s; `gone` while it has no screen |
| `ticket`   | `{ id }`                                         | view `Ticket`                                                                                |
| `control`  | `{ id, action: "take" \| "renew" \| "release" }` | `{ resource, ticket? }`; `unsupported` when `capabilities.control` is `false`                 |
| `direct`   | `{ id, action: "view" \| "take" \| "release" }`  | `{ ticket? }`, see [Direct path](#direct-path); `not_found` when this machine does not run the device, `unsupported` on the hub |
| `focus`    | `{ id }`                                         | Always fails: `failed` for a browser, which the Mac app takes as its cue to select the tab itself, else `unsupported` |
| `stop`     | `{ id }`                                         | Always `unsupported`; kept so older clients get an answer instead of an unknown method       |
| `dismiss`  | `{ id }`                                         | `{}`; a browser leaves the lists until an agent uses it again. `unsupported` for the rig's devices |

Event `rpc.custom.resources.changed` `{ ids }`: reload `list` (the ids are a hint).

`Ticket` = `{ ticket, expiresAt, path, loopbackPort }`. Redeem it within 60 s; an open connection outlives it.
URL: the server origin + `path` + `/snapshot|/stream|/input` + `?ticket=…`, or `http://127.0.0.1:<loopbackPort>` when the
client runs on the server's machine with no proxy in front. Every `path` is `/resources/<encoded id>`, whatever machine
runs the device. Tickets are signed with a secret made at each start of the server and never leave it otherwise.

| Route                                     |                                                             |
| ----------------------------------------- | ----------------------------------------------------------- |
| `GET /resources/<id>/snapshot[?maxWidth]` | Current screen (`image/jpeg` or `image/png`)                |
| `GET /resources/<id>/stream[?formats]` (WebSocket) | Live stream and, with a control ticket, input; `formats=h264,jpeg` says the viewer shows video too |
| `GET /resources/<id>/stream` (plain HTTP) | MJPEG (`multipart/x-mixed-replace`) when the stream is JPEG |
| `POST /resources/<id>/input`              | `{ events: Input[] }` with a control ticket                 |

## Rig

A resource exists for every item of `alocacoes` in the rig's `status.json` that is not `desligando`, is no physical
phone (`celular`) and is on a machine the rig reaches (`ok`). Read fields: `id`, `maquina`, `nome`, `plataforma`
(`ios`, `android`), `estado` (`ligando`, `ocupado`, `desligando`; any other is ready), `modo` (`manual` for `rig get`,
`test` for `rig run`), `sessao`, `instancia`, `serial`, `console`, `udid`, `celular`; and `aqui.nome` of the status, the
machine that copy of it is on. An item that cannot be read is skipped alone. A status older than 15 s lists nothing: the
rig stopped, and nobody knows what still runs.

When an allocation goes, its viewers get `end { reason: "ended" }`, Alexandre's control ends without a notice (no screen
is left to look at again) and its `rig view` is killed.

### rig view

`rig view <allocation id>` gives one device's screen and input over stdin and stdout, whatever machine runs it. The
server starts it when someone first looks or touches, keeps one per device for every viewer, and lets it go 90 s after
the last use: an iOS stream takes seconds to start again. It must not run as Bun itself, so `BUN_BE_BUN` is removed.

Both directions carry messages of `[u8 kind][u32 big-endian length][payload]`. Kind `0x02`, only from the rig, is one
frame exactly as viewers receive it (below, "Binary messages"). Kind `0x01` is JSON:

| Server → rig                                         |                                                                                                |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `{ type: "start", profile, format }`                  | Stream. May come again on the same process, which then only goes on: the server replays the last `hello`, `meta` and frame      |
| `{ type: "ack", n }`                                  | Frames taken since the process started. At most 3 may be on the way, so with nobody watching the capture pauses; 12 of video    |
| `{ type: "profile", value: "standard" \| "economy" }` | The quality wanted from now on                                                                 |
| `{ type: "format", value: "jpeg" \| "h264" }`         | What every viewer can show from now on. A device without video, and an older rig, go on with pictures                           |
| `{ type: "keyframe", behind? }`                       | A video frame that stands by itself is needed; `behind`: a viewer's network did not keep up, so the rate also falls for a while |
| `{ type: "snapshot", id, maxWidth? }`                | One picture, also without a stream; answered with the same `id`                                |
| `{ type: "input", id, event }`                       | One input of the stream protocol; up to 8 without an answer, to be applied in the order they come |
| `{ type: "stop" }`                                   | End the process; so do the end of its stdin and SIGTERM. It has 10 s to clean up before SIGKILL |

| Rig → server                                             |                                                                                          |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `{ type: "ready" }`                                      | First, once the device answers; at most 30 s after the start                             |
| `{ type: "hello", format, width, height, scale?, codec? }`, `{ type: "meta", value }`, `{ type: "notice", message }` | As in the stream protocol |
| `{ type: "snapshot", id, mime, data, width?, height? }`  | `data` in base64                                                                         |
| `{ type: "snapshot_error", id, message }`                |                                                                                          |
| `{ type: "input_ack", id, error?, at? }`                 | `at`: when it was applied, on the clock of the frames' capture times. `error` is never shown or logged: it could repeat what was typed |
| `{ type: "error", message }`                             | The device cannot be shown any more; viewers get the message and the process is ended     |

Unknown kinds and messages are ignored. A process that ends with another code than 0 gives its last line of stderr as the
reason.

### Direct path

The hub is the only server that lists the rig's devices, and it is not where most of them are: a touch on a simulator of
the Mac went from the Mac to the hub and back, and so did the picture. A server that is not the hub and knows one
(`OPENCODE_SUMMARY_HUB`, with the password it already uses for the summaries) therefore also shows the devices of its own
machine, without listing them:

1. The app gets the device from the hub, as always, and asks each other saved server that answers for
   `direct { view }`. The one that runs the device gives a ticket for its own `/resources/*`.
2. **Assumir controle** is the hub's `control { take }` first and then `direct { take }`, which asks the hub before it
   gives a control ticket. Agents are refused by the hub's lock, as on the hub's path.
3. While Alexandre uses the device, this server renews the hub's control every 20 s. It asks every 3 s whether the hub
   ended it, and its own ends 10 s before the hub's would, so control never lasts here longer than there. Without the hub
   nobody takes control here.
4. Giving back is `direct { release }` and then the hub's `release`: the agent hears of it only when no input is left.

The app goes back to the hub's path, control included, when the direct one fails, and tries the short one again after
30 s. Nothing new is exposed: the same ports, proxy, tickets and password, between servers that already talk. A rig that
does not say `aqui` yet, or an older server, leaves only the hub's path.

### What needs a newer rig

The server and the apps work with the rig from before these messages, which ignores the ones it does not know. What only
starts once the rig of its `faster-streaming` changes is installed, on its server and on the devices' machines:

| With the rig from before                                                   | With the newer one                              |
| -------------------------------------------------------------------------- | ----------------------------------------------- |
| Simulators come in pictures, whatever `format` asks; `keyframe` is ignored | H.264 when every viewer can show it             |
| Only the hub's path: no `aqui`, so `direct` answers `not_found`            | The direct path                                 |
| An iOS stream takes 4 to 5 s to start with nothing running                 | About 2 s                                       |
| `input_ack` has no `at`: `echo` goes by the order of the frames            | `echo` goes by the time the input was applied   |
| A `serve-sim` may be left behind when a stream is killed                   | It always ends with its stream                  |

Inputs sent without waiting for each answer, and the browser's faster captures, work with both: the older rig also applies
inputs in the order they come. Measured with it on 2027-01-01, delays as below: a drag on a simulator gets 57 to 60 points
per second, in order and in time, instead of 16; a touch shows as before; the first picture takes as long as before.

## Stream protocol

Text messages server → client: `features { ack, auth, profiles, echo }` (first),
`hello { format: "jpeg"|"png"|"h264", width, height, scale?, codec? }`,
`control { holder: "user"|null, expiresAt?, mine }`, `meta { value }` (kind state such as `{ url, title }`),
`stats { hub, capture?, frames, bytes, replaced, dropped, inFlight?, applied }` (every 2 s), `echo { seq }`
([Measuring](#measuring)), `notice { message }` (an adapter's
diagnosis, shown discreetly), `pong { t, hub }`, `error { message }`, `end { reason }`. `error` messages include
`not_in_control`, `unsupported`, `input_failed` (an input could not be applied; the event is never echoed),
`input_overflow` and `invalid_ticket`; `login { id, result: filled|changed|failed }` answers a `login` input, to the viewer
in control alone; a failing stream ends with `error` carrying the adapter's message.

`meta.rotation` is reserved for the clockwise turn the viewer must still apply to show frames upright (the iOS
Simulator streams its portrait framebuffer); the viewer maps touches back through it. A device orientation that is
only informative, because frames already arrive upright (Android), goes in `meta.orientation`.

Binary messages are frames: `u8 version = 1`, `u8 flags` (bit 0 keyframe), `f64` big-endian capture time (epoch
ms; the receipt time when the source gives none), payload (one JPEG/PNG image or one H.264 access
unit). A new viewer gets `features`, `control`, the cached `hello`, the latest `meta` and the last keyframe at once.

Text messages client → server: `ping { t }`, `input { events, seq? }` (≤ 64 events) and, only when `features` lists them,
`ack { n }`, `profile { value: "standard"|"economy" }` and `auth { ticket }`; on an `h264` stream also `keyframe`, when a
frame could not be decoded. Input coordinates are normalized to the
frame (0…1, top left): `touch { phase: began|moved|ended|cancelled, x, y, pointer? }`, `scroll { x, y, dx, dy }`
(fractions of the frame), `key { key, modifiers? }` (DOM key names), `text { text }` (never logged),
`button { button: home|back|recents|lock|volume-up|volume-down|rotate-left|rotate-right|app-switcher }`,
`navigate { action: url|back|forward|reload|tab, url?, target? }` (`tab` follows the browser tab `target`), and for the
browser's `meta.login` and `meta.passkey`, `login { id, target, origin, username?, password?, code? }` (never logged) and
`passkey { id, action: decline|approve }`. Without control the answer is
`error not_in_control`; a device that takes no input gives `error unsupported`.

## Delivery and flow control

Each viewer is served on its own, so a slow viewer never holds back a fast one sharing the same capture.

- **Acknowledgements.** A client that sends `ack { n }` (frames received on this connection) has at most
  `maxFramesInFlight` = 3 unacknowledged frames on the way. This bounds lateness through the 4096 proxy and TCP,
  which the server's own socket buffer cannot see. Clients without `ack` are limited by that buffer: 512 KiB for
  images.
- **Newest frame wins.** An image frame that does not fit replaces the viewer's single held-back frame, sent as soon
  as the viewer acknowledges, drains (WebSocket `drain`, MJPEG `pull`) or after a 30 ms retry. The last frame of a
  burst therefore always arrives, which matters for sources that only send changes. H.264 cannot skip: a delta that
  does not fit (2 MiB budget, 12 frames unacknowledged) is dropped, and once the viewer has room again the source is
  asked for a keyframe.
- **Video.** An iOS simulator moving at 30 frames per second costs 40 Mbit/s in pictures and 4 in H.264, so video is used
  whenever every viewer of the device says it can show it (`formats`). One that cannot, such as a thumbnail, which skips
  frames, turns the stream to pictures for all while it watches: one capture serves everybody. `hello.codec` is the
  decoder's configuration (avcC) and a frame is one access unit. The emulators' and the browser's captures are pictures.
- **The source follows.** The browser is captured, and the rig told how many frames were taken, only when some viewer
  can take another, so a slow link slows the capture down instead of piling up frames nobody receives.
- **Profiles.** `profile` asks for `standard` or `economy`; the stream follows the most demanding viewer. The iPhone asks
  for economy on cellular or Low Data Mode.
- **Telemetry.** `stats` gives each viewer its own counters and, for sources that report capture times, the
  capture → server age of the last interval (p50/p95). With the pong's `hub` clock the client estimates the clock offset
  (from the fastest round trip) and measures capture → arrival, decode and capture → on screen.
- **Control on the same socket.** `auth { ticket }` swaps a socket's ticket in place (a control ticket after taking
  control), so taking or giving back control does not tear the stream down. A stream also outlives its last viewer
  (5 s for the browser, 90 s for the rig), so a reconnecting viewer gets the cached frame at once.
- **MJPEG fallback.** Counted in bytes (512 KiB), with `Cache-Control: no-store, no-transform` and
  `X-Accel-Buffering: no`; the newest part is held back like a WebSocket frame and repeated once after 100 ms when
  nothing newer follows, because an HTTP client shows a part only when the next boundary arrives.

## Measuring

What Alexandre feels is the time from a touch to the picture that shows it, across machines whose clocks differ. With
`features.echo`, a client numbers its inputs (`seq`) and the server sends `echo { seq }` right before the first frame
captured after that input was applied: the client then needs only its own clock. Only the newest input still waiting for
a frame is told. On a screen that moves by itself the frame proves the input was applied, not that it changed anything.
`stats.applied` counts the inputs the resource applied; between two reports it gives the points per second of a drag.

`script/measure-resources.ts` measures a device against this checkout's server code: touch → frame, points per second and
how much longer a drag takes on the device than under the finger, frames per second, KB per frame and time to the first
frame, with the delay and the bandwidth of each network leg as options. Compare two revisions with the same options.

Measured on 2027-01-01 on the Mac with the newer rig, with the delays between Mac, hub and viewer simulated (26 ms each
way, as measured
then), touch → changed pixel in the median (p90 of a run varies from 165 to 380 ms on iOS, before and after):

|                                         | Before          | Hub's path     | Direct, viewer 30 ms away | Direct, on the Mac |
| --------------------------------------- | --------------- | -------------- | ------------------------- | ------------------ |
| iOS, touch → pixel                      | 160–170 ms      | 157–168 ms     | 111–119 ms                | 53 ms              |
| Android, touch → pixel                  | 190 ms          | 190 ms         | 140 ms                    | not measured       |
| iOS, drag, points per second            | 16, 100 ms late | 60, in time    | 55–58                     |                    |
| Android, drag (the emulator draws 30/s) | 15, 60 ms late  | 30–33, in time |                           |                    |
| iOS, moving: size of a frame            | 180 KB          | 16 KB          |                           |                    |
| iOS, moving, at 10 Mbit/s               | 7 frames/s      | 29             |                           |                    |
| iOS, economy, at 4 Mbit/s               | 11 frames/s     | 28             |                           |                    |
| iOS, first frame, nothing running       | 4.1–4.3 s       | 1.8–2.1 s      | 1.7–2.0 s                 | 1.9 s              |

The browser, local relay, before → after: key → frame 145 → 60 ms, scroll → frame 270 → 120 ms, 2 → 4.5 frames per second
while scrolling.

## Input queue

Inputs run in order per resource, through a bounded queue (128 pending; lifting a finger is always
accepted, anything else beyond the limit gets `input_overflow`). Consecutive moves of the same finger collapse into
the newest position and adjacent text joins into one insert; `began`/`ended`/`cancelled`, keys, buttons and text
keep their order. A rig device takes up to 8 inputs without waiting for the answers, since it applies them in the order
they arrive: one at a time, a device 50 ms away took 16 points of a drag per second and heard of its end 100 ms late. The
browser takes one at a time. Every input carries the control token that queued it and is sent only if that token still
holds the resource. Giving control back (or expiry) drops pending inputs at once, waits for the inputs in flight, lifts
fingers still down (`touch cancelled` at their last position) and only then announces the hand-back to viewers and the
session. After Expo serve-emu's `control-input-queue.ts` (expo-device-hub rev `42918bc`).

## Browser

A `chrome:browse:<owner>` resource is an OpenCode session's tabs in Alexandre's own Chrome, reached through browse's
relay on the server's machine. browse gives clients no CDP and shows every tab to every caller, so the server keeps the
tabs the session's calls named or opened, and their popups. Liveness is one tab list every 5 s for every browse resource
(no relay or no browser: `stopped`; none of its tabs left: it goes); frames are polled captures in CSS pixels (every
100 ms while an input runs and for 2 s after it, else every 250 ms in control, 1 s watching, 2 s on economy). The
address, the focus, the login and the tab list are read beside the captures, never before one, and a reading older than
another already shown does not count. A capture not answered in 3 s is given up and tried again. These resources outlive
a restart of the server, without the handoff,
the control and the machine. The contract and its trade-offs are in [browse-handoff-remoto.md](browse-handoff-remoto.md).

Its `meta` in the stream, replaced whole on every change: `{ url, title, canGoBack, canGoForward, targetID, tabs:
[{ id, title, url }], focus: { editable, field?, origin? }, editTaps, login, passkey, viewport? }` (`login` and
`passkey`, or `null`: [browse-handoff-remoto.md](browse-handoff-remoto.md), "Logins" and "Passkeys"). `focus.field` is one of `text multiline
password email username url tel number search one-time-code`; values are never read. `editTaps` counts taps that land on
an editable field, so a viewer reopens its keyboard on the field that already had focus.

## Control lock

"Assumir controle" gives Alexandre the resource until he returns it or 2 minutes pass without input. Meanwhile agents are
refused with "Alexandre está usando … ; aguarde":

- **A device**: every `shell` command of the session that asked for it, and any other session's command that contains its
  name, serial or UDID as a word. The owner waits even for commands about something else, because a device is reached
  through `ssh`, scripts and tools no reading of the command can be sure about. Its parent and siblings do not: parallel
  subagents, each with its own device, must not stop because Alexandre took one.
- **A browser**: the session's browse calls that touch a tab, any session's call naming one of its tabs, and `browse`
  commands or requests to the relay's port in the shell. Other commands go on.

The lock is cooperative: it protects a shared screen, not a secret. It lives on the server that shows the device, so it
does not reach sessions of another server. When control returns, the owner's session gets a message (without resuming):
"Alexandre interagiu com … Reavalie a tela". Only watching never blocks an agent.

## Owners

- **A device's** is the session that asked the rig for it, with `source: "rig"` and, when the rig knows it, the
  `instanceID` of its server. Of this server's sessions the list gives the family's root, the agent and the titles.
  Another server's session goes out with `rootSessionID` equal to `sessionID`: only its own server knows the family, and
  the app joins it with the one it has from there.
- **A browser's** is the last session that used it (`source: "command"`). It moves to `previousOwner` once that session
  is gone or has not used it for 12 h, unless it is in use now.

## iOS

`ResourceViewerScreen` picks the kind view (`IOSSimulator/`, `AndroidEmulator/`, `Chrome/`), each built on
`ResourceViewerShell` (layout B): the screen fills the view with floating glass controls — close, status pill
(`iPhone 17 · ao vivo · 38 ms`, frame age or round trip, see below), who controls it, a side column of kind tools and the bottom
**Assumir controle** / **Devolver controle**. In control the screen gets a primary-colored border and a
**Você no controle** pill (menu: show controls, give back).

Showing and hiding the controls never steals a touch meant for the resource: while only watching, touches do not
reach the resource, so a tap on the screen toggles the controls. In control, every touch on the screen goes to the
resource except on the floating controls, which register their frames with `.excludedFromTouches(model, key)` (the
shell registers its own top bar, side tools, bottom bar, pill and handle; kinds register extra floating controls).
Taking control hides the controls; a small edge handle (draggable along the edge, position remembered) and the
**Você no controle** pill bring them back, and kinds may keep them shown (Chrome's address bar). Floating controls
that may cover the app, such as Android's navigation pill, also use `.resourceDraggable(key)` so Alexandre can move
them. Kinds without side tools pass `EmptyView` as `tools` and the column disappears;
`ResourceControlBar(model:accessory:)` puts a kind's control between the button and the hint (Android's pill).
Floating controls use `.resourceGlass(shape, tint:)` instead of Liquid Glass: a blurred material tinted with the
theme background, a hairline border and a soft shadow keep text legible over light pages in the dark theme and dark
ones in the light theme (Liquid Glass shapes also merge with neighbors, and a merged non-interactive shape swallowed
the close button's taps). `ResourceTouchOverlay` maps touches to the aspect-fit frame (multi-touch, touch
indicator). A stream `meta.rotation` (clockwise 0/90/180/270, the iOS Simulator in landscape) turns the picture
upright in `ResourceFrameView` and maps touches back to the unrotated frame (`OpenCodeKit/ResourceScreenGeometry`);
`ResourceKeyboard` forwards the iPhone keyboard as `text`/`key` inputs, with a content type (Chrome uses
`.password` for password autofill: kinds set `model.keyboardStyle`, a `ResourceKeyboardStyle` of content type,
keyboard type, secure entry and Return key). Frames decode one at a time and the newest waiting frame always follows,
so the last frame of a burst is never lost. Video frames are all decoded, in order, and only the newest is shown. One that
cannot be decoded asks for a keyframe; after three in a row the viewer opens the stream again in pictures.

`ResourceViewerModel` owns the connection. Each socket has a generation; late messages and decodes from an older one
are dropped. The stream counts as live (`connected`) only after a frame or pong on the current socket; a ping goes
out every 2 s and 7 s without any answer drops the socket and reconnects, with a backoff that starts over after a
connection that worked. Input availability is separate from video: an `input_failed`/`input_overflow` error or a
failed send shows a short notice and marks input unavailable until it clears. With servers that list them in
`features`, the model acknowledges every frame, asks for `economy` on cellular or Low Data Mode (`NWPathMonitor`) and
takes control with `auth` on the open socket instead of reconnecting; giving control back keeps the socket. At every
connection to a rig device it tries the [direct path](#direct-path) first. Closing
the viewer (`finish()`) gives control back without reopening anything; the app going to the background suspends the
stream and coming back reconnects at once. The status pill shows how old the picture was when it reached the screen
(capture → on screen, clock-corrected) while frames flow, otherwise the round trip; a long press lists the
measurements (touch → screen, whether the path is direct, the first frame, frame age, capture → device, capture → server, decode, round trip, frames and KB per second, quality, held
back and dropped frames). Source `notice`s and stream errors appear briefly above the bottom controls.

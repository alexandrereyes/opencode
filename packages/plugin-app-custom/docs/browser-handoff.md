# Browser handoffs

Rev. 2026-12-07 (refuse browser-driving `browse` CLI commands in `shell` while the `browse` MCP is active; coerce
numeric-string `tab`/`tabs` on `browse` MCP calls for providers that flatten union schemas). Earlier: 2026-12-04
(browse 0.3.0: the plugin runs `handoff` itself; captchas are handed off at once), 2026-11-22
(browse 0.1.5: a handoff's `tab` may be a chosen id), 2026-11-16 (browse 0.1.0: its `handoff` and `demonstrate`
tools), 2026-11-07. When an agent drives Alexandre's Chrome through [browse](https://github.com/anomalyco/browse) and
asks him to do something only a person can (login, 2FA, captcha, payment), the `handoff` tool blocks until he clicks
**Continue** on a card in the tab, for up to 10 minutes; `demonstrate` does the same while browse records what he
shows. Nothing is reported to the session meanwhile (no progress, no elicitation), so without this module the session
only looks like it is working. This module makes such a call attention of kind `browser`: "Precisa de você" in the apps, the Live Activity,
the watch and one push. It uses public plugin APIs only; no core change.

## The plugin's own handoff (rev. 2026-12-04)

**Why.** Up to browse 0.1.5 the relay held the handoff and still took input on its tab, so the apps' viewer could
operate the page and tap the relay's Continue card. Since browse 0.2.0 a handoff the relay holds refuses every input
tool on its tab (`browse blocked <tool>: a handoff is waiting on the user in this tab`), its card accepts only a click
made on the real page, and no route ends it. A handoff on a browser nobody sits at (the worker's) could then only time
out. So the agent's `handoff` call no longer reaches the relay: the plugin replaces that tool's execution and runs the
wait. The relay holds no handoff, and keeps taking Alexandre's input from the apps.

**One path for every browse version.** The replacement applies whatever the relay's version (checked on 0.1.5 and
0.3.0), rather than only where the relay's own handoff stopped working: the plugin ships before or with a new browse,
one behavior is tested instead of two, and nothing has to read the relay's version. It uses only what the viewer
already relies on in production: `tabs`, `eval` in browse's isolated world and `click`.

**What the agent gets.** The same tool, arguments and answers as browse's: `message`, `tab` (integer or chosen id) and
`timeoutSeconds` (default 600); `{"outcome":"continued","tab":…}` on Continue, and a failed call whose text is
`{"outcome":"timeout"|"closed"|"cancelled","tab":…}` when the time runs out, the tab closes, or the call is stopped or
replaced by another handoff on the same tab. A call browse would refuse at once (no message, no tab, a tab that is not
open, a bad `timeoutSeconds`) fails at once here too. An interrupted session ends the wait like any interrupted call.

**The card.** While it waits, the plugin keeps a card with the agent's message and a **Continue** button on the page,
drawn through browse's isolated world: the page's own scripts cannot read or press it (closed shadow root, state
outside the page's world, only real input counts), and a page's content security policy does not block it. It sits at
the bottom right, above the page's dialogs; a second button moves it to the top when it covers what he needs. A
navigation removes it with the page and the plugin draws it again within half a second, so a login that crosses pages
keeps its card. Continue is read by polling the page twice a second.

**Continue**, any of:

- a tap on the card in the apps' viewer (as before: no app change), or a click on it in the Chrome window itself;
- `custom.browser-handoffs/continue` (below), for an app button and for pages that cannot show a card (the browser's
  internal pages, a tab that does not answer).

browse's toolbar button no longer continues a handoff: it knows of none.

**Agents while a handoff waits.** Any session's browse call that would act on the handoff's tab is refused before it
runs, in browse's own words (`browse blocked <tool>: a handoff is waiting on the user in this tab`, plus not to work
around it): the page is Alexandre's until he continues, and an agent must not press the card. Reading it stays allowed
(`screenshot`, `screenshot_diff`, `snapshot`, `console`, `network`, `pdf`, listing tabs), other tabs stay free, and
another `handoff` on the same tab replaces the waiting one, which ends `cancelled`. This is on top of the lock while
Alexandre holds control (`browse-handoff-remoto.md`, section 0), which stays as it was.

**Limits.**

- `demonstrate` is still browse's: it records what the user does, which the plugin cannot. On browse 0.2.0 and later
  the relay refuses the viewer's input during a demonstration, so one can only be done in the Chrome window itself.
- The tool's permission rule is no longer asked at call time (the plugin cannot ask it); a rule that denies the tool
  still removes it from the agent's tools.
- The replacement is installed once browse's tools are registered, which the plugin looks for during the first minute
  of a Location and again on every model step and browse call. A `handoff` in a model step that began before that (a
  session resumed in the first seconds after a server start) is told to call again, which then works.
- The card is in the page's top document.
- **Shell CLI guard and numeric tab coercion (rev. 2026-12-07).** While a Location has `browse` MCP tools registered,
  `shell` commands that invoke a browser-driving `browse` CLI subcommand (`handoff`, `demonstrate`, `navigate`, `click`,
  `tabs`, `execute`, etc.) are refused before execution and redirected to the matching MCP tool, so handoffs never
  bypass notifications or remote control and page calls stay tracked; setup/admin commands (`status`, `update`,
  `restart`, `--help`, `--version`) and remote `ssh`/`docker` commands stay allowed. On `browse` MCP calls, numeric
  string `tab` and `tabs` arguments (e.g. `"701215742"`) are coerced to integers before execution so providers that
  flatten JSON Schema `["integer", "string"]` unions do not fail with invalid chosen-slug errors.

## Captchas (rev. 2026-12-04)

Alexandre wants a captcha or any interactive challenge handed off at once, never attempted by the agent. browse 0.1.5
said so; browse 0.3.0 says the opposite in three places. The plugin answers each:

- **The `handoff` tool's description** is the plugin's: "Never solve a captcha or another interactive challenge
  yourself, and do not try it first: hand it off at once."
- **The warning on a blocked page** ("Try solving it first; if it doesn't clear, don't retry-loop or reload — call
  handoff(…)") is rewritten in every browse result, wherever it travels, to browse 0.1.5's "Don't retry, reload or try
  to solve it: call handoff(…)".
- **browse's MCP server instructions** ("Try solving a captcha first; hand it off if it doesn't clear") cannot be
  edited by a plugin, so the plugin adds a system instruction of its own that overrides them: a captcha or another
  interactive challenge goes to `handoff` at once, with no attempt, retry or reload. It is added only to requests that
  offer browse's tools, directly or inside Code Mode, and its text never varies, so it costs one prompt cache miss when
  it first appears. A session whose agent is denied browse while Code Mode has other tools still receives it, which is
  harmless.

This applies on every machine, the Mac included.

## Detection

- `ctx.tool.hook("execute.before")` and `"execute.after"` fire for every tool call of the plugin's Location,
  including the calls inside Code Mode's `execute` (core runs `beforeExecute`/`executeTool` for each inner call).
  Their `id` is the tool part of the transcript: Code Mode's `execute`, or browse's own call when it is a direct tool.
- A call counts when its tool is browse's `handoff` or `demonstrate` (`browse_handoff`, `browse.handoff`,
  `browse_demonstrate`, `browse.demonstrate`; `detect.ts`). The message is the call's `message`, whitespace collapsed
  and clipped to 1000 characters (rev. 2026-11-17, was 120: the apps' card and Resolver show the whole instruction;
  the Live Activity and the push clip their copies to 120); without one, `Conclua a etapa no navegador e clique em Continue` (`Demonstre o fluxo…`
  for `demonstrate`). Its `tab` (browse's integer, or since rev. 2026-11-22 a chosen id like `work-mail`, which the broker
  resolves to the integer) is where the resource of `browse-handoff-remoto.md` shows it.
- It **waits** once it has run for 3 s (`limits.graceMs`, the permission alert delay), unless it ended before.
- It **ends** on `execute.after` (same input object, or the same message and tab in the same tool part when a hook
  replaced it),
  on `session.tool.success`/`failed` of its tool part (Code Mode interrupts pending inner calls when its program
  returns), on `session.execution.succeeded`/`failed`/`interrupted` of its session (an interruption skips the hook),
  on `session.archived`/`deleted`, and when its Location unloads. A server restart forgets everything, as the call
  is gone too.
- The registry is process-wide (`globalThis.opencodeCustomBrowserHandoffs`): a call fires the hooks of its own
  Location only, while Sessões, the family and the hub read across Locations. Only the instance that saw a call start
  settles it and announces it, so each change is announced once.

### False positives and misses

Since rev. 2026-11-16 the tool itself says it hands off, so there is no heuristic left: a `handoff` call that browse
refuses at once (no `tab`, a tab that is not open, an unknown chosen id) ends within the grace period and never shows.
browse's own `execute` (for clients without a code mode, or `OPENCODE_BROWSER_TOOLS=execute`) is no longer read:
OpenCode gets the plain tools, and code passed to `execute` is not inspected for `handoff(` any more.

## RPC `custom.browser-handoffs`

`POST /api/rpc/custom.browser-handoffs/list` with `{"input":{"sessionID"?: string}}` returns `{ data: Handoff[] }`,
the waiting calls (oldest first), all sessions or one:

```ts
Handoff {
  id: string          // "brw_…", the call's own ID
  sessionID: string   // the session that runs it: top-level or a subagent
  callID: string      // the waiting tool part (Code Mode's execute, or browse's call)
  messageID: string
  message: string     // ≤ 1000 characters (120 before rev. 2026-11-17)
  since: number       // epoch ms the call started
}
```

Event `rpc.custom.browser-handoffs.changed` `{ sessionID }`: a call of that session started waiting or ended. The apps
reload on any `rpc.*` event, so the fields below follow without a read of their own.

Rev. 2026-12-04: `POST /api/rpc/custom.browser-handoffs/continue` with `{"input":{"id": string}}` (a listed handoff's
`id`) returns `{ continued: boolean }`: `true` when it ended that handoff's wait as Continue (the call then returns
`continued` and the usual `changed` with `ended` follows), `false` when it no longer waits or is a demonstration.
Optional for the apps: a tap on the card does the same.

## Where it shows

| Surface                                             | Field                                                                                                                                                                 |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessões (`custom.navigation`)                       | `browserAt` (newest start), `browserCount`, `browserText` (newest message) per Session; the app rolls them up to the root like `questionAt`                           |
| Session family (`custom.session-family` `snapshot`) | `browser: Handoff[]`, root first then descendants, oldest first; the conversation names the waiting tool part                                                         |
| Live Activity (`live-activity.md`)                  | `counts.browser` (only when > 0), `attention`/`sessions`/`needs` of kind or status `browser`, after permissions; part of `activeTotal` and `attentionTotal`           |
| Watch (`watch.md`)                                  | the same state; no `requestID` (nothing to answer on the wrist); the complication key gains `browser`                                                                 |
| Push (`session-notifications.md`)                   | `Navegador: <message>`, `attention: "browser"`, no `requestID`, `apns-collapse-id: attention:<sessionID>`, once per call, through the Live Activity when there is one |

Precedence everywhere: question > permission > browser > failed > working > unread.

## Finishing it from the apps

Rev. 2026-11-07: a waiting handoff also gets a `resourceID`, the resource that shows its tab in the viewer; see
`browse-handoff-remoto.md`. Rev. 2026-11-16: every handoff whose `tab` the relay lists gets one (browse names the tab in
the call; nothing is guessed). Rev. 2026-11-22: also by chosen id; the tab joins the session's resource and leaves any
other session's.

## Compatibility

- **Old app, new server:** unknown fields are ignored; the Live Activity decodes kind and status `browser` as unknown,
  the push shows as a plain notification. `counts.browser` is absent while nothing waits.
- **New app, old server:** no `browser*` field, no `browser` list, no event: nothing changes. A server from before
  rev. 2026-12-04 has no `continue` method: the call fails and the app keeps the card.
- **Old app, server of rev. 2026-12-04:** nothing to change. The Continue it taps in the viewer is now the plugin's
  card instead of browse's, in the same corner of the page.

## Tests

`docs/live-activity/state-browser.json` is the normative Live Activity state with a handoff, shared with the
apps' tests. `test/browser-handoff.test.ts` (detection, the resource ID and the tabs of a call, grace period, every way
a call ends with browse's own answers, two Locations, the tracker, the notifier, Sessões and the family).
`test/browser-handoff-wait.test.ts` covers the plugin's own handoff: every way it ends, the refusal of other calls on
its tab, the captcha rewrite, and the replacement of the tool in OpenCode's real tool registry (plugin registered
before browse's tools, direct call and Code Mode, and the tool OpenCode registers for a real MCP server named `browse`).
`script/e2e-browser-handoff.ts` runs real Luna 6 / low prompts on an owned sandbox against `test/fixture/browse-mcp.ts`
(a fake browse MCP) and `test/fixture/browse-relay.ts` (a fake relay): no real relay, no Chrome. It checks every
surface above, the clear on the apps' `continue` and on interruption, and that a browse call that is no handoff never
shows; `--keep-waiting` leaves one session waiting for app captures. `script/browse-relay-check.ts` runs the real thing
against a real relay and browser (`browse-handoff-remoto.md`, section 6).

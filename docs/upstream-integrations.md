# Upstream integrations

Each upstream revision integrated into `custom`, newest first: its baselines,
integration points, and validation. Upstream overrides and their reconciliation
live in `docs/upstream-overrides.md`.

Feature-specific custom integration points added after the last upstream merge are documented separately:
[Sessão mestra](custom-master-session.md) records the reusable Session active/form-reply plugin surfaces, target-Location
permission routing, fixed-baseline overlap and parity tests. [Session resources](../packages/plugin-app-custom/docs/resources.md)
adds one line to `packages/server/src/handlers/shell.ts`: `shell.create` waits for `Plugin.awaitActivation`, as
`core/session/shell.ts` does, so plugin `shell` hooks apply to the first shell of a cold Location
(`packages/server/test/shell.test.ts`).

## Custom web app removal — 2026-10-29

The custom web app (`packages/app-custom`, `packages/ui-custom`, `packages/session-ui-custom`) was removed in
`chore: remove the custom web app`; its last revision is the tag `web-custom-final` (`0d5165d4b`). The native iOS and
Mac apps are the custom clients, and the release now embeds upstream's `packages/app` unchanged. Later integrations
therefore have no custom UI port to adapt or reconcile, and the 71 UI entries of `docs/upstream-overrides.md` are
resolved as dropped.

- Back to the integrated upstream baseline (`d4a6223d0`): `packages/cli/script/{app-assets.ts,build.ts}` (no `--custom`
  build), `packages/cli/src/services/web-ui.ts` and `packages/cli/test/web-ui.test.ts` (no extra blob CSP sources),
  `packages/storybook`, `.github/workflows/{test.yml,storybook.yml}`, `infra/webapp.ts`, the root `dev:web` and
  `bench:devex` scripts, and `packages/client/package.json` (the custom-web-only `session-metrics` module is deleted).
- `custom-release.ts` typechecks `packages/app` instead of `app-custom`; `custom-server.ts` and `custom-sandbox.ts` serve
  and build `packages/app`. The sandbox deletes `dist/sw.js`, because upstream always registers it in production builds.
- The iOS theme generator's inputs (the resolver, the theme JSON files and `colors.css`) moved from `packages/ui-custom`
  to `packages/ios-custom/script/theme`; `generate-themes.ts` reproduces the committed iOS themes byte for byte.
- Shared overlap against `d4a6223d0`, with the command of the 2026-09-17 beta integration below: **50 → 47 modified files, 739 → 732 added
  lines, 63 → 59 removed lines**. Across all shared paths (outside the custom packages, `docs` and `.agents`): 90 → 75
  modified files.

## Customizations in upstream code

Every custom change that remains in upstream-owned packages after the plugin offload of 2026-10-30 (branch
`plugin-offload` from `2bf5bb098`), against the integrated upstream revision `8ab0a0bf70` (2.6.3). Each was kept because
the custom plugin (`packages/plugin-app-custom`) cannot provide it through upstream's plugin API without losing behavior
or guarantees; the plugin never calls the server's own HTTP API as a workaround.

### Overlap

Measured with `git diff --numstat --diff-filter=M 79349e840 HEAD` at the offload (against `73abe63ac` after the
2026-11-13 integration: 31 files, +565, −28 in the first set and 53 files, +1053, −46 in the second, which now include
the later customizations listed below; against `de291ab7b` after the 2026-11-22 integration, without the
`packages/cli/{script,test}/custom-` files: 32 files, +567, −26 and 56 files, +1057, −44; against `0059964677` after
the 2026-12-04 integration: 35 files, +607, −33 and 63 files, +1201, −61, down from 38 files, +614, −46 and 70 files,
+1164, −64 against `de291ab7b` just before it, mostly because the measured context fix left; against `8ab0a0bf70` after
the 2026-12-18 integration: 36 files, +586, −30 and 68 files, +1171, −56. The five files more are
`packages/plugin/src/message.ts`, which upstream now also has, the two regenerated Rust client files and two new
upstream test files adapted below; after the two changes of 2026-12-18 that keep a stuck Location from stopping the
others: 39 files, +614, −34 and 71 files, +1200, −60):

- `packages/{core,server,protocol,schema,plugin,client,tui}/src`, `packages/cli/src` and `packages/cli/script`: **43 →
  23 modified files, +698 → +442 lines, −30 → −19 lines**.
- All shared paths outside `packages/plugin-app-custom`, `packages/ios-custom`, `docs`, `.agents` and `bun.lock`: **69 →
  35 modified files, +1300 → +663 lines, −84 → −25 lines**. The `custom:upstream-check` guardrail adds one line each to
  `AGENTS.md` and `package.json` (+665); the move of the session tools to `sessions/` changes no upstream-owned file
  besides the custom Core test `core/test/tool-opencode-session-read.test.ts`, still an added file.

### Removed or moved by the offload

- Retry hook HTTP metadata (`event.http` in the `retry` session hook): removed with its test and docs; no plugin used
  it.
- `Effect.die(new Error(...))` in `tool/read-filesystem.ts`, `tool/runtime.ts`, `workspace.ts` and
  `database/sqlite.workerd.ts`: back to upstream's `Effect.die("...")` (merge residue; no test or lint depends on it).
- `storage.update` (`KV.update`, host, both SDKs, adapter): now `src/storage.ts` in the plugin, `update` over
  `get`/`set` under one process-wide lock (`packages/plugin-app-custom/docs/host-context.md`).
- `storage.adoptLegacy` (`KV.adoptLegacy`, host, SDKs): removed. The production database already has both adoption
  markers (`plugin-adopted:<custom.app-mentions hex>:snippets:catalog` and `…:preferences:profile`) and both namespaced
  keys; checked read-only on 2026-10-30. The orphaned legacy `snippets:catalog` row stays untouched.
- `created` on permission requests and forms (Schema, Core, OpenAPI, Client): now `src/request-times.ts` in the plugin,
  from the `permission.asked`/`form.created` event times; `permission.test.ts` and `session-instances.test.ts` are
  upstream's again. No native app decodes `created` on those payloads.
- `session.archive` in the plugin SDK: replaced by upstream's `session.update({ archived })`, which the host honors
  (a custom two-line fix at the offload; upstream's own code since #61036, integrated with 2.4.4). The plugin interrupts and waits before its children and again before the archive, as the host did.
- The custom "Finding and reading previous sessions" section of the built-in OpenCode skill
  (`core/src/plugin/skill/opencode.md`): removed. The user's own `~/.agents/skills/opencode` replaces the built-in skill
  (same ID) and carries an updated version of that workflow, so the section never reached a session.
- Custom server tests (`packages/server/test/plugin-*.test.ts` and the shared-cursor case of `message.test.ts`) moved to
  `packages/plugin-app-custom/test/server-*.test.ts`; `packages/server/package.json` and `packages/cli/package.json` (an
  unused `@opencode/core` devDependency left by the removed updater) are upstream's again. The plugin takes
  devDependencies on `@opencode/client`, `@opencode/core`, `@opencode/server` and `@opencode/util`.
- Test additions whose custom subject is gone are upstream's again:
  `client/test/{import-boundaries,promise,solid-data}`, `schema/test/contract-hygiene`, `server/test/process` (removed
  maintenance route) and `core/test/worktree`.
- The stale `revert.plan` section of `services/www/.../build/plugins/effect.mdx`.
- `packages/protocol/openapi.json` was stale at `2bf5bb098` (`check:generated` failed: it lacked
  `session.permissions.updated`); it is regenerated.
- Replay-only durable event `session.permissions.updated` (definition and inventory entry in
  `packages/schema/src/session-event.ts`, projector, message updater, `schema/test/event-manifest.test.ts`, Client types
  and OpenAPI event enums): removed; those files are upstream's again. Read-only queries of the production database on
  2026-10-30 (`~/.local/share/opencode/opencode.db`, the live server's `OPENCODE_DB`): the `event` table has 0 rows and
  no type matching `%permission%` (`event_sequence` has 1,386 rows, which carry no event types). Nothing else feeds
  durable events: `Bus.replay` has no caller outside tests, session import and export move `Session.Info` plus messages
  (`core/src/session/transfer.ts`), and no V1 migration or sync path names the type.
- Agent-scoped tools (`agents` in `packages/schema/src/tool.ts`, the filter and `agent` parameter of `Tool.snapshot` in
  `packages/core/src/tool.ts`, its call in `packages/core/src/session/context.ts`, the custom case of
  `core/test/tool-registry.test.ts`, `core/test/tool-opencode-master-visibility.test.ts`): removed on 2026-10-30 by
  Alexandre's decision; those files equal upstream again. Hiding the Mestra tools from other agents was context hygiene,
  not a security boundary (an agent with a shell can drive the server through `opencode2 api`). They are now ordinary
  tools that any agent may call, in the custom `sessions` namespace (`tools.sessions.<name>`, with the former
  `opencode.session_read` as `tools.sessions.read`, the only pinned one; `packages/plugin-app-custom/docs/sessions.md`);
  the Mestra's instructions name their exact paths. Measurements and the behavior for other callers:
  `docs/custom-master-session.md`, "Agent scoping removed" and "Session tools outside the Mestra".

### Remaining customizations

Transient generation can select a model and reasoning variant for one request. The native clients can ask for a
quick prediction with the conversation's context while the next regular message keeps the user's selection.
The HTTP contract, generated clients, API reference and transport test below can revert together once upstream
exposes the same per-request choice. The existing generation service already supports it.

Antigravity's ACP bridge uses direct MCP tools. File: `packages/core/src/session/context.ts`; test in
`packages/core/test/session-runner.test.ts`; hook declared in `packages/plugin/src/{effect,promise}/session.ts`.
`context.ts` triggers the provider-scoped `experimental.tool.mode` hook, in the Effect and Promise session APIs, with
the model upstream selects for the request. When a plugin answers `direct`, it layers an `execute` deny over the tool
policy, so the tool snapshot, full Code Mode (and with it upstream's Code Mode REPL, since 2.6.3) and the MCP guidance
follow it, and it leaves out the Code Mode instruction sources (`CodeModeInstructions` and
`CodeModeAgents.instructions`): a direct-tool session must not receive instructions to call `execute`. Upstream's
subagent depth limit (2.6.3) still reads the unmodified policy. The worktree hint needs no adaptation since 2.4.4: upstream's
`packages/core/src/tool/plugin/opencode.ts` picks it from the tools present in the request. Retire this adaptation
when upstream supports provider-scoped tool discovery.

Audio on the Anthropic Messages protocol. Files: `packages/core/src/session/model-request.ts` (`messages` joins the APIs
that can carry audio), `packages/ai/src/protocols/anthropic-messages.ts` and its Rust counterpart
`packages/ai-rs/crates/opencode-ai/src/protocols/anthropic_messages.rs` (an inline `audio` block, in user messages and
tool results), their changelogs and tests. The Antigravity worker speaks Messages, and Gemini takes audio, but Core
replaced every audio file with an error before the request left. The audio block is not part of Anthropic's API, so it
only goes to a model whose `capabilities.input` lists `audio`; on 2026-12-26 no models.dev model on an Anthropic package
did, which leaves the models that declare it in `opencode.json`. The plugin cannot provide it: Core's check runs after
the `context` hook, and a tool result only carries what the protocol serializes. Exit: upstream carries audio on
Messages.

Plugin context extensions. Files: `packages/core/src/plugin/host.ts`;
`packages/plugin/src/{job,mcp,message,request}.ts`,
`packages/plugin/src/{effect,promise}/{job,message,request,mcp,plugin,session,index}.ts` and `promise/adapter.ts`; test
hosts `packages/core/test/plugin/{host,fixture}.ts` and `packages/core/test/fixture/policy.ts`; docs in
`services/site/.../build/plugins/{server,effect}.mdx` and `packages/plugin/src/{,effect/}README.md`. Upstream's plugin
context has no equivalent for any of them; each is an upstream proposal candidate, and leaves when upstream ships it.

- `session.active` and `session.view`: upstream's HTTP operations of the same name, exposed to plugins. Consumers:
  `sessions` (inventory, `mark_read`), `live-activity` tracker, `watch` delegation, `voice`.
- `permission.reply`, resolved in the session's Location (upstream's `permission.reply` looks in the plugin's own
  Location, so a request of another Location is not found). Consumers: `sessions` `answer`, `watch` replies. The custom
  `session.form.reply` left with 2.6.3: upstream's plugin context now has `session.form` (`list`, `create`, `get`,
  `reply`, `cancel`), resolved in the session's Location with the same ownership check, and the plugin uses its
  `reply`.
- `message.list`, with `MessagePage.Cursor` in `packages/schema/src/session-message-page.ts` (re-exported as
  `@opencode/plugin/message`, a module upstream also has since 2.6.3 for its hook `Message` type; tested by `schema/test/session-message-page.test.ts`): paged transcripts with the server's
  cursor encoding (`plugin-app-custom/test/server-message-cursor.test.ts`). Core cannot import the plugin, so the cursor
  stays shared in Schema while `message.list` is in Core. Consumers: `sessions` (`read`, `status`, `search`),
  `transcript`, `voice`, `watch` delegation, `live-activity`.
- `request.pending`: pending permissions and forms of the live Locations, without booting historical Locations and
  without waiting for one that is still booting (see "No sweep over every Location waits for one that is booting"
  below). Consumers: `navigation`, `requests`, `watch`, `live-activity`, `sessions`, `session-family`.
- `job.background`, with `Job.backgrounded` in `packages/core/src/job.ts` (`core/test/job.test.ts`): running background
  shells and subagents with their sessions. Consumers: `navigation`, `live-activity`.
- `mcp.callTool` (`MCP.ToolResult`/`CallToolError` in `packages/plugin/src/mcp.ts`). Consumer: `app-mentions`
  (`list_apps` of the Codex computer-use server).
- `session.family` and `familyBoundaries` (`packages/core/src/session/family.ts`,
  `packages/schema/src/session-family.ts`, `core/test/session-family.test.ts`): recursive descendant summaries, pages
  and revert boundaries in SQLite without decoding transcripts. Consumers: `custom.session-family` (context column,
  revert), `sessions`.
- `session.scan` (`packages/core/src/session/store.ts` and `session.ts`, `packages/schema/src/session-scan.ts`,
  `core/test/session-scan.test.ts`, `schema/test/session-scan.test.ts`): ID-ordered pages with `messageAt` (latest user
  or assistant message) and `completionAt` (latest durable succeeded or failed execution). Consumers: `navigation` (the
  apps sort rows by `messageAt`, `SessionList.interactionAt`), `sessions`, `master`, `archive`, `chats`,
  `live-activity`. Upstream's `session.list` pages by time and its `Session.Info` has neither time (`time.updated` moves
  on renames, metadata and archive; `time.idle` is not the last message), so the plugin would need one message read per
  session.
- `experimental.generate.textStream`, with `Generate.textStream` in `packages/core/src/generate.ts` (the model
  resolution of `text` shared as `chatModel`; tests in `core/test/generate.test.ts`, stubs in
  `core/test/{tool-image-generate,tool-media-target-environment,tool-video-generate,video-generation}.test.ts`,
  `server/test/{generate,schema-error,video-generate,video-restart}.test.ts`
  and the test hosts): the stateless `text` generation as its deltas arrive,
  in process only (no HTTP route or Client type), not retried, a failed stream failing as
  `ProviderRequestError` (upstream removed the `provider-error` event in #60812; provider failures fail the stream). The
  plugin context's `experimental.generate` is upstream's `Omit<ExperimentalGenerateApi, "video" | "speech">` (video
  jobs and streamed speech are server-only) plus `textStream`. Upstream's `generate.text` returns only at the end, so a plugin cannot tell a slow reply
  that keeps streaming from a stalled one. Consumer: `custom.dictation` (5 s inactivity limit,
  `packages/plugin-app-custom/docs/dictation-review.md`). Exit: upstream ships a streamed stateless generation.

Other customizations:

- Skill `slash` (`packages/schema/src/skill.ts`, frontmatter `slash` / `metadata.opencode/slash` in
  `packages/core/src/config/plugin/skill-file.ts`, `slash: true` on the built-in Report skill in
  `packages/core/src/plugin/skill.ts`, `Skill.Info` in the built-in OpenCode skill's API reference
  `packages/core/src/plugin/skill/opencode/api/skill.md`, which is generated from the schema, OpenAPI and Client
  types). Consumer: the iOS and Mac composer, which lists skills
  with `slash: true` from `/api/skill` in its `/` menu (`OpenCodeKit/ComposerSources.swift`), and user skills that set
  it. The field must be in the public schema to be encoded. Exit: upstream skill slash flag.
- `Plugin.awaitActivation` in `packages/server/src/handlers/mcp.ts` (#54191, see `docs/upstream-overrides.md`) and in
  `shell.create` of `packages/server/src/handlers/shell.ts` (plugin `shell` hooks on a cold Location, see
  `packages/plugin-app-custom/docs/resources.md`); tests `server/test/{mcp,shell}.test.ts`. Exit: upstream merges
  #54191 and awaits activation in `shell.create`. Upstream closed #54191 unmerged on 2026-11-09 and its `AGENTS.md`
  ("Plugin Loading") now forbids such waits in handlers, so the exit became: the native apps recover from a partial
  first answer through `mcp.status.changed`, and the plugin's `shell` hooks no longer need the first shell of a cold
  Location (see `docs/upstream-overrides.md`). `rpc.call` in `packages/server/src/handlers/rpc.ts` keeps the same wait,
  which upstream removed in #63040: the native apps call the custom plugin's RPCs on Locations the server has just
  opened, and without it nine `plugin-app-custom` server tests fail with `RPC is unavailable: custom.<name>`. Exit: the
  apps wait for `plugin.updated` (or retry) before their first RPC on a Location.
- Compatibility skill watcher reconciliation in `packages/core/src/config/plugin/skill.ts` (`CompatibilityPlugin` and
  `sourceWatches.retain`; upstream moved the plugin there from `compatibility.ts` in 2.4.4) and
  `core/test/config/skill.test.ts`. `watch` skips the `subscribe` when the watch is already held. Known limitation: a
  `skills/` directory deleted and recreated at the same path within the 100 ms debounce keeps its existing watch, which
  may stay bound to the removed directory until the Location reopens. Details and exit: its entry in
  `docs/upstream-overrides.md`.
- A wake with nothing to promote starts no execution (2026-11-05, our own fix, no upstream PR or issue; related but
  not the same: #52378, #59565). Files: `packages/core/src/session/run-coordinator.ts` (optional `idle` check before a
  non-forced start: such a wake skips `started`, the drain and `settled`; wakes meanwhile ring its doorbell as usual;
  `run` never asks. A `run` that joins an execution started by a non-forced wake still in its `idle` check would
  otherwise get that execution's exit, which succeeds with no `started`, drain or `settled` when the wake is skipped;
  an explicit resume (including restart recovery) landing in that window would return without draining. The execution
  records that it was skipped, and a `run` that joined it runs again once it ends, so explicit resumes always run.
  Joining an execution that really drains is unchanged. Test in `core/test/session-run-coordinator.test.ts`: "a resume
  that joins a wake skipped as idle still runs" (fails without the retry: no `started`, drain or `settled`)) and
  `packages/core/src/session/execution.ts` (the check: `SessionInbox.boundary` with the reach of
  an unforced fresh drain, the same entry test as `SessionRunner.drain` in `runner/llm.ts`; `Empty` or `Parked` is
  idle). **Why:** a doorbell rung while an execution runs (for example a
  repeated notice admission, a scheduler re-wake) outlives that execution when it fails, since `settle` starts a
  successor for it; the work it announced was already taken, so the successor's drain returns `Complete` at once and
  publishes `Execution.Succeeded`, which overwrites `idle_outcome = failed`. On 2026-11-05 a root whose provider was
  unreachable (`getaddrinfo ENOTFOUND`) recorded `idle failed` and, 2 ms later with no message between, `idle succeeded`,
  so the apps showed an answer instead of the error; a subagent showed the same +4 ms pair on 2026-11-04. An idle wake
  with nothing pending also published a `started`/`succeeded` pair. Work admitted during the failing execution still
  runs in a successor, explicit resumes (`run`, restart recovery) always run, and a successful execution still drains
  its doorbell inside the same busy period. Tests in `core/test/session-execution.test.ts`: "a wake whose work the
  failing execution already took leaves the failure as its last terminal" and "an idle wake with nothing to promote
  starts no execution; an explicit resume still runs" fail on `78a5228bf0` (terminals `started, failed, started,
  succeeded`; an empty `started, succeeded`) and pass with the fix; "work admitted while an execution fails still runs
  in a successor" passes on both. Two `core/test/session-move.test.ts` cases held an execution open with an empty wake;
  they now use an explicit resume. **Exit:** at each upstream integration, compare upstream's `run-coordinator.ts`
  (`start`/`settle`), `execution.ts` and `runner/llm.ts` (empty-drain `Complete`) with this change, and run the three
  tests above against upstream's code; drop the patch only when upstream proves the same behavior (no terminal after a
  redundant wake, failure kept), not because the merge is clean. Between `79349e840` and upstream `dev` `893e8dc43f`
  (2026-11-05) `run-coordinator.ts` did not change; `execution.ts` and `runner/llm.ts` changed only in #60974 (trace)
  and #61421 (perf). At `73abe63ac` (2.3.0) upstream's `start`/`settle` are unchanged (it only adds `draining` and
  `interruption`) and the first two tests still fail on upstream's `run-coordinator.ts` and `execution.ts`, so the
  patch stays. At `de291ab7b` (2.3.2) `run-coordinator.ts` is unchanged, `execution.ts` only provides the Code Mode
  background job (`CodeModeJob.Current`, #64343) and shares the `wake` closure, and the first two tests still fail
  with upstream's two files, so the patch stays. At `0059964677` (2.4.4) `run-coordinator.ts` only gains
  `withoutParentSpan` on its fiber runtime and an interrupt that claims recorded wakes in the settlement window;
  `start`/`settle` are unchanged. `execution.ts` and `runner/llm.ts` moved to pure inbox boundaries with a drain
  position (#66879): `nextPromotable` is gone, the drain's entry test is now `SessionInbox.boundary` returning `Empty`
  or `Parked`, and the check was rewritten on that same call. The first two tests still fail with upstream's two files
  (a second drain after the failure; an empty wake drains), so the patch stays. #63416 (`wake_on_restart`) does not
  conflict: a marked row is pending input, so its restart wake is never idle. Upstream's test "a user stop retires a
  report wake received during the parent execution" (`session-execution.test.ts`, timed out) opened an execution with
  an empty wake and now uses an explicit resume, and three `subagent-report.test.ts` cases that asserted no report
  after an empty wake (automation child, Code Mode `agent()` child, control-only periods) now resume explicitly and
  assert the drain ran, since they would otherwise pass without executing. "reports a directly prompted child when it
  goes idle" admits a prompt to the child's inbox and wakes it, the production path, instead of an empty wake.
  Upstream's subagent reports (#63209) run in `settled`, so the patch now skips `settled` only for the
  idle wake: an interruption before `started` settles as upstream (`subagent-report.test.ts`, "reports a
  creation-tick cancellation exactly once"). Five empty-inbox wakes of `core/test/subagent-report.test.ts` that stand
  in for a notified child use an explicit resume, as in `session-move.test.ts`; in production such a wake follows an
  admitted inbox item. #61880 (retries for `ENOTFOUND`/`EAI_AGAIN` for up to an hour) changes the retry policy, not this
  terminal, and is not applied. At `8ab0a0bf70` (2.6.3) `run-coordinator.ts` gains continued turns (`run` with
  `continued`, passed to the drain), `activeNonStopping`, and a `run` that no longer joins an execution whose drains
  already ended (#68568); `start`/`settle` are otherwise unchanged. `execution.ts` holds subagent reports behind
  `subagent_join` (#71464) and settles subagent jobs when the terminal publication fails (#71245); the drain's entry
  test is still `SessionInbox.boundary` with `SessionRunner.reach`. The first two tests still fail with upstream's two
  files (a second drain after the failure; an empty wake drains), so the patch stays, reapplied on the new code; a
  resume that joined a skipped wake passes `continued` on. Thirteen empty wakes of upstream's tests that stand in for a
  notified child resume explicitly: twelve in `core/test/subagent-report.test.ts` (eleven in the ten cases that
  failed, one in a case that asserts silence and would have passed without executing) and one in upstream's new `core/test/subagent-join-restart.test.ts`.
- No sweep over every Location waits for one that is booting (2026-12-18, our own change, no upstream PR). Files:
  `packages/core/src/location-service-map.ts` (the optional `readyContext`), `packages/core/src/location-services.ts`
  (`readyContext`, and `cachedContexts` skipping a boot in flight) and `packages/core/src/plugin/host.ts`
  (`request.pending` reads through `readyContext`); tests `core/test/location-stuck.test.ts` and
  `core/test/plugin/pending.test.ts`. **Why:** on 2026-12-18 the Mac's server stopped answering the native apps for
  thirty minutes. One Location's boot never finished (next item), and `request.pending`, which the apps' navigation,
  permission and session-family reads all go through, walked every cached Location and waited for that boot, so each
  of those reads waited forever, whatever Location it was asked on. The map offered only reads that join a boot in
  flight. A Location that is still booting has no permission request or form yet, so leaving it out loses nothing,
  and a boot has no deadline, so waiting for it can be waiting forever. Upstream's idle sweep has the same wait: with
  one boot stuck it stopped evicting every other idle Location, which `cachedContexts` skipping boots in flight also
  cures; a stuck Location is now evicted like an idle one once its time to live passes. Without the change, three
  cases fail: `pending()` does not answer within two seconds while a boot is held, the map hands nothing out as ready,
  and the idle sweep never evicts the idle Location. **Exit:** upstream offers a read of the Locations that finished
  booting (or bounds a Location's boot) and its idle sweep stops waiting on boots in flight; then use upstream's and
  drop `readyContext`. Worth proposing upstream: the idle-sweep half reproduces with upstream alone.
- A missing directory is rejected before its ancestors are read (2026-12-18, our own containment, no upstream PR).
  File: `packages/core/src/instance.ts` (one line moved: `FileSystem.node` is listed right after `Location.node`
  instead of after `FileSystemSearch.node`); test `core/test/location-stuck.test.ts`. **Why:** a Location's nodes
  build one after the other in the listed order, each after its dependencies. The node that rejects a missing
  directory was listed twenty-fifth, so Config (a dependency of the third) had already walked the directory's
  ancestors, resolving and listing each one. On macOS `/home` is an automounter trigger, and on the production Mac
  opening it does not return (`ls /home` hangs there; its metadata reads fine). A request for a directory under
  `/home` that does not exist (the Linux host's home, which a client sends to the Mac's server now and then) therefore
  never got its 404: the boot waited inside Config forever, and stayed cached in that state. Reproduced on an isolated
  server with the plugin loaded, and equally on the release before the 2.6.3 integration, so it is not a regression
  of that integration: what changed is that opening `/home` now blocks on that Mac. Listed first, the same check
  answers 404 in about 60 ms. A directory that exists under an ancestor that blocks would still wait; the item above
  keeps that from reaching the other Locations. **Exit:** upstream rejects a missing directory before any node reads
  its ancestors, or bounds the boot; then restore upstream's order. Worth an upstream issue: boot a Location for
  `<existing parent>/missing` on a filesystem where resolving or listing the parent never returns, and the request
  never answers.
- Private environment (2026-11-09, our own change, no upstream PR). Files: `packages/util/src/private-env.ts` (new,
  with `private-env.test.ts`), `packages/server/src/process.ts` (one `PrivateEnv.load()` at the top of
  `ServerProcess.start`), `packages/core/src/config/variable.ts` (`{env:NAME}`) and `packages/core/src/integration.ts`
  (env-method connections and their resolution), tests `core/test/config/config.test.ts` and
  `core/test/integration.test.ts`. **Why:** server secrets from MyCredentials (`docs/custom-macos.md`, "Secrets from
  MyCredentials") must reach `{env:…}` in configuration, env-method integrations and the custom plugin without being
  inherited by agent shells, MCP servers and other children, where an `env` would put them in an agent's context and
  skill scripts would use them unmasked. Removing them from `process.env` after start is not enough: Bun hands the
  process's initial environment to every `Bun.spawn` without an explicit `env` (verified on Bun 1.4.4), and `ps eww`
  reads it. So they never enter the environment: the launcher names a command in `OPENCODE_PRIVATE_ENV_COMMAND`,
  `ServerProcess.start` runs it before anything spawns or reads configuration and keeps its `NAME\0value\0` output in
  a `Map` under `Symbol.for("opencode.private-env")`, which the plugin (a separate build) reads too. Reads fall back to
  `process.env`, so nothing changes without the variable. **Exit:** upstream offers a way to give the server secrets
  that its children do not inherit; until then, at each integration check that `{env:}` substitution and env-method
  connections still go through `variable.ts` and `integration.ts`, and that `ServerProcess.start` runs before the
  first spawn. At 2.6.3 all three hold. The gateway provider plugins upstream added (Bifrost, Kong, LiteLLM, Portkey,
  model discovery) read their own API-key variables straight from the process environment, outside `PrivateEnv`; none
  is used here.
- MCP OAuth for Google Workspace (2026-11-09, our own change, no upstream PR). Files: `packages/schema/src/mcp.ts`
  (`oauth.authorization_params`, a string map), `packages/core/src/mcp/oauth.ts`, `packages/core/src/mcp/pool.ts` (the
  pool key names `authorization_params`, as its `satisfies Record<keyof Mcp.OAuthConfig, …>` requires for every OAuth
  field), `core/test/mcp/oauth.test.ts` (the two custom cases, moved there when upstream reorganized the MCP tests in
  2.4.4 and deleted `core/test/mcp-oauth.test.ts`), and the generated `packages/protocol/openapi.json` and
  `packages/client/src/promise/generated/types.ts`, plus, since 2.6.3, the Rust client's
  `packages/cli-rs/crates/api-types/src/types.rs` and `packages/cli-rs/crates/plugin/src/script/opencode-plugin.d.ts`,
  which `bun run generate` in `packages/client` now also writes. **Why:** Google's
  remote Workspace MCP servers (`gmailmcp`, `drivemcp`, `docsmcp`, `sheetsmcp`, `calendarmcp`.googleapis.com) need
  two things upstream lacks. (1) Google issues a refresh token only when the authorization request carries
  `access_type=offline` (and `prompt=consent` to get one again); the SDK has no hook for extra parameters, so every
  login lasted about an hour. `authorize` now adds `authorization_params` to the URL, never replacing a parameter the
  flow set (`client_id`, `scope`, `state`…). (2) Those servers answer `initialize` and `tools/list` without a token and
  reject only tool calls, so the server showed as connected, every call failed and `/mcps`, the web app and the iOS/Mac
  apps never offered a sign-in (they do only for `needs_auth`). `connectProvider` now fails `token()` (upstream's `AuthProvider` since #62827; `tokens()` before) with
  `UnauthorizedError` when the config has a pre-registered `oauth.client_id` and no stored credential, so the server
  reports `needs_auth` before any request; servers without `client_id` keep upstream's behavior. Tests "adds configured
  authorization parameters without replacing the flow's own" and "reports needs_auth before calling a server with a
  pre-registered client and no credential" fail without the change. **Exit:** upstream supports extra authorization
  parameters (or Google sends refresh tokens without them) and marks such anonymous-listing OAuth servers as needing a
  login; until then, compare `connectProvider` and `authorize` in `mcp/oauth.ts` at each integration. **At 2.4.4
  (`0059964677`):** upstream now adds `access_type=offline` itself when the authorization endpoint is
  `accounts.google.com` (#66636), so that key is redundant in the config; it still never sends `prompt=consent`, which
  Google needs to issue a refresh token again, so `authorization_params` stays. Upstream also ends a connection in
  `needs_auth` when a call is refused for authorization (#66636), and Google answers an anonymous `tools/call` with
  HTTP 401 (checked on `calendarmcp`, 2026-12-04), so without the local check the server would show as connected until
  its first call fails. The local check keeps it in `needs_auth` from the start, with no request and no catalog until
  the login; kept by decision on 2026-12-04. Exit for that half: accept upstream's behavior and drop the check and its
  test. **At 2.6.3 (`8ab0a0bf70`):** upstream changed `oauth.ts` for identities (#68709: a server with `identity` uses
  that token and ends in `needs_auth` without one), a lazy MCP SDK import (#68629) and keeping the credential when a
  proactive refresh is rejected (#67997). It still sends no `prompt=consent` and still lets a pre-registered client
  without a credential connect anonymously, so both halves stay; the two custom tests pass.
- Tests only: custom tests that drive plugin code through Core's fixtures stay in Core, because they need Core's test
  preload and HOME isolation: `core/test/tool-opencode-master-{ensure,ensure-bundle,model}.test.ts`,
  `core/test/tool-opencode-session-read.test.ts`, `core/test/plugin/app-mentions.test.ts`; host tests
  `core/test/plugin/{pending,session-controls}.test.ts`; adapter test `plugin/test/session-controls.test.ts`. In
  `cli/test/debug-paths.test.ts` the spawned CLI drops `OPENCODE_CONFIG_DIR` and `OPENCODE_DB`, so a run from a shell
  with the live server's environment cannot reach production paths. Exit: the plugin package gets a test preload with
  Core's HOME isolation (the Core tests), or upstream isolates the spawned CLI itself (`debug-paths`).
- Repository level: root `AGENTS.md` (fork policy), `package.json` (`custom:*` scripts, the `@expo/serve-sim` patch of
  the copy the release carries for the rig, in `patches/@expo%2Fserve-sim@0.10.3.patch`), `bun.lock` (the custom packages' workspace
  entries and dependencies) and `.gitignore` (`.playwright-cli/`, the Playwright CLI's local state). They stay while the
  fork exists. `packages/cli/script/custom-*.ts` and `packages/cli/test/custom-*.test.ts` do not exist upstream.

### Changed upstream files

Every upstream-owned file that differs from the integrated baseline, one exact path per line, without globs.
`bun run custom:upstream-check` (`packages/cli/script/custom-upstream-check.ts`) compares this list with the files that
`HEAD`, the uncommitted changes and the untracked files change against `git merge-base HEAD upstream/dev` (or
`--base <sha>`). It fails on a changed file missing here and on an entry that no longer differs. Upstream-owned means
everything outside the custom areas, none of which exists upstream: `packages/plugin-app-custom/`, `docs/`,
`.agents/`, and the `packages/cli/script/custom-` and `packages/cli/test/custom-`
prefixes. A new entry also needs its reason and exit condition above; the `#` lines name the group.

```text
# Antigravity direct tools (packages/plugin/src/{effect,promise}/session.ts are listed under Plugin context extensions)
packages/core/src/session/context.ts
packages/core/test/session-runner.test.ts
# Audio on the Anthropic Messages protocol
packages/core/src/session/model-request.ts
packages/core/test/session-model-request.test.ts
packages/ai/src/protocols/anthropic-messages.ts
packages/ai/test/provider/anthropic-messages.test.ts
packages/ai/CHANGELOG.md
packages/ai-rs/crates/opencode-ai/src/protocols/anthropic_messages.rs
packages/ai-rs/crates/opencode-ai-replay/tests/anthropic_messages.rs
packages/ai-rs/crates/opencode-ai/CHANGELOG.md
# Plugin context extensions (Remaining customizations)
packages/core/src/plugin/host.ts
packages/plugin/src/job.ts
packages/plugin/src/mcp.ts
packages/plugin/src/message.ts
packages/plugin/src/request.ts
packages/plugin/src/effect/index.ts
packages/plugin/src/effect/job.ts
packages/plugin/src/effect/mcp.ts
packages/plugin/src/effect/message.ts
packages/plugin/src/effect/plugin.ts
packages/plugin/src/effect/request.ts
packages/plugin/src/effect/session.ts
packages/plugin/src/promise/adapter.ts
packages/plugin/src/promise/index.ts
packages/plugin/src/promise/job.ts
packages/plugin/src/promise/mcp.ts
packages/plugin/src/promise/message.ts
packages/plugin/src/promise/plugin.ts
packages/plugin/src/promise/request.ts
packages/plugin/src/promise/session.ts
packages/client/src/promise/api.ts
packages/core/test/plugin/host.ts
packages/core/test/plugin/fixture.ts
packages/core/test/fixture/policy.ts
packages/plugin/src/README.md
packages/plugin/src/effect/README.md
services/site/src/docs/content/build/plugins/effect.mdx
services/site/src/docs/content/build/plugins/server.mdx
# generate.textStream
packages/core/src/generate.ts
packages/core/test/generate.test.ts
packages/core/test/tool-image-generate.test.ts
packages/core/test/tool-media-target-environment.test.ts
packages/core/test/tool-video-generate.test.ts
packages/core/test/video-generation.test.ts
packages/server/test/generate.test.ts
packages/server/test/schema-error.test.ts
packages/server/test/video-generate.test.ts
packages/server/test/video-restart.test.ts
# message.list cursor
packages/schema/src/session-message-page.ts
packages/schema/test/session-message-page.test.ts
# job.background
packages/core/src/job.ts
packages/core/test/job.test.ts
# session.family
packages/core/src/session/family.ts
packages/schema/src/session-family.ts
packages/core/test/session-family.test.ts
# No sweep over every Location waits for one that is booting (packages/core/src/plugin/host.ts is listed above)
packages/core/src/location-service-map.ts
packages/core/src/location-services.ts
packages/core/test/location-stuck.test.ts
# A missing directory is rejected before its ancestors are read
packages/core/src/instance.ts
# session.scan
packages/core/src/session.ts
packages/core/src/session/store.ts
packages/schema/src/session-scan.ts
packages/core/test/session-scan.test.ts
packages/schema/test/session-scan.test.ts
# Skill slash
packages/schema/src/skill.ts
packages/core/src/config/plugin/skill-file.ts
packages/core/src/plugin/skill.ts
packages/core/src/plugin/skill/opencode/api/skill.md
packages/protocol/openapi.json
packages/client/src/promise/generated/types.ts
packages/cli-rs/crates/api-types/src/types.rs
packages/cli-rs/crates/plugin/src/script/opencode-plugin.d.ts
# Per-request model for transient generation (OpenAPI, Promise types, Rust types and plugin declarations shared above)
packages/protocol/src/groups/session.ts
packages/core/src/plugin/skill/opencode/api/session/generate.md
packages/client/src/effect/api/api.ts
packages/client/src/effect/generated/client.ts
packages/client/src/promise/generated/client.ts
packages/client/test/promise.test.ts
packages/cli-rs/crates/api-types/src/client.rs
packages/cli-rs/crates/plugin/src/client-samples.json
packages/cli-rs/crates/plugin/src/operations.json
packages/cli-rs/crates/plugin/src/pipe/compat.js
# Plugin.awaitActivation
packages/server/src/handlers/mcp.ts
packages/server/src/handlers/rpc.ts
packages/server/src/handlers/shell.ts
packages/server/test/mcp.test.ts
packages/server/test/shell.test.ts
# Compatibility skill watcher
packages/core/src/config/plugin/skill.ts
packages/core/test/config/skill.test.ts
# A wake with nothing to promote starts no execution
packages/core/src/session/run-coordinator.ts
packages/core/src/session/execution.ts
packages/core/test/session-execution.test.ts
packages/core/test/session-run-coordinator.test.ts
packages/core/test/session-move.test.ts
packages/core/test/subagent-report.test.ts
packages/core/test/subagent-join-restart.test.ts
# Private environment
packages/util/src/private-env.ts
packages/util/src/private-env.test.ts
packages/server/src/process.ts
packages/core/src/config/variable.ts
packages/core/src/integration.ts
packages/core/test/config/config.test.ts
packages/core/test/integration.test.ts
# MCP OAuth for Google Workspace (openapi.json and generated types.ts are listed under Skill slash)
packages/schema/src/mcp.ts
packages/core/src/mcp/oauth.ts
packages/core/src/mcp/pool.ts
packages/core/test/mcp/oauth.test.ts
# Tests only
packages/core/test/tool-opencode-master-ensure.test.ts
packages/core/test/tool-opencode-master-ensure-bundle.test.ts
packages/core/test/tool-opencode-master-model.test.ts
packages/core/test/tool-opencode-session-read.test.ts
packages/core/test/plugin/app-mentions.test.ts
packages/core/test/plugin/pending.test.ts
packages/core/test/plugin/session-controls.test.ts
packages/plugin/test/session-controls.test.ts
packages/cli/test/debug-paths.test.ts
# Repository level
AGENTS.md
package.json
bun.lock
.gitignore
patches/@expo%2Fserve-sim@0.10.3.patch
```

### Validation

- Root `bun run check` passes (oxlint: 1,477 warnings, as on `2bf5bb098`); `check:generated` in `packages/protocol`
  passes.
- `bun run test` per package in a clean environment (`env -i` with `HOME`, `TMPDIR`, an empty `AZURE_CONFIG_DIR`, no
  `OPENCODE_*`/`XDG_*`), `2bf5bb098` → offload: Schema 93 → 92, Util 135, Protocol 10, Client 242 → 241, Plugin 39,
  custom plugin 294 → 305 (two skipped, no failure), SDK 39, Server 120 + 1 failure → 112, CLI 400 (nine skipped),
  CodeMode 1,473, Core 7,034 → 7,029 (23 skipped). The counts move with the removed and moved tests listed above (Server
  also drops the custom "defaults message pages to 50 entries" case of upstream behavior). The only failures left are
  Core's 11 GitLab OAuth cases (port 8080 held by OrbStack), on both revisions. The Server failure `serves custom app
  RPCs from the same Location plugin over HTTP`, now in the custom plugin, is fixed: Effect's default `ConfigProvider`
  snapshots `process.env` when first used in the process, so the test now provides a fresh one after setting
  `OPENCODE_LLM_PROXY_URL`.
- After the legacy event removal and the Mestra ensure lock fix, root `bun run check` and the Schema, Protocol, Client,
  Plugin, custom plugin, Server and Core suites were rerun with the same results (the custom plugin gains
  `test/master-ensure.test.ts`, which fails with the former module-scope lock).
- A bundled build of `src/storage.ts`, evaluated twice (two Effect copies, as the release bundle is per Location), keeps
  40 concurrent increments through the host's storage.
- Isolated source sandbox (4177, own home, credentials copied read-only, production untouched): a permission request
  (`POST /api/session/:id/permission`) and a question form carry no `created`; `custom.navigation` reports
  `permissionAt` and `questionAt` within the creation window, identical from two Locations; `custom.live-activity`
  `snapshot` reports the same `since`; `custom.session-family` and `custom.requests` list both requests, and replies
  clear them; 20 concurrent `custom.snippets` saves and 20 concurrent `custom.preferences` mutations alternating between
  two Locations all persist; `/api/skill` keeps `slash` from frontmatter and serves the user's OpenCode skill;
  `custom.transcript` `list` answers; `custom.archive` on a `claude-haiku-5-5` session that was still generating
  interrupts it (outcome `interrupted`), archives it and leaves no active execution.

## Upstream source branch

Integrate from `upstream/dev`. Since 2.0.27 (2026-10-12), upstream publishes the
`latest` channel from `dev`, its default branch. `v2`, the source through 2.0.26,
stopped at `4617210822bdbb31e5749751afbfb4584ccedac8` (2026-10-10) and is an
ancestor of `dev`. The local clone fetches only the branches listed in
`remote.upstream.fetch`, so it must include
`+refs/heads/dev:refs/remotes/upstream/dev`. In the fork, `origin/dev` is a stale
copy from 2026-02-16 and there is no `origin/v2`.

The upstream-owned files that name the default branch (`AGENTS.md`,
`script/lint-changed.ts`, `script/publish.ts`, `.opencode/command/rmslop.md`,
`services/update`) switch to `dev` with the first integration from `dev`. In the
`AGENTS.md` conflict, keep the custom branch guidance and replace `v2` and
`origin/v2` with `dev` and `upstream/dev`.

## V2 integration — 2026-12-18

### Baselines

- Custom parent: `5babae2ee1`.
- Integrated upstream: `8ab0a0bf705d6f956fe0c81061e9b3a2279f19f4` (`upstream/dev`, source of the published 2.6.3
  `latest` release, `metadata.github.sha` on 2026-12-18; 6,657 commits after `0059964677`). The tag `v2.6.3`
  (`af61279cc0`) is that commit plus the version bump. `253e2f46da`, `chore(release): v2.6.3 (#72391)`, is the bump
  merged back into `dev` two hours later, 23 commits ahead (desktop, terminal and `packages/data` work the published
  release does not contain); it is not the release source and is not integrated. `upstream/dev` was 78 commits ahead
  (`dbcbf8dc36`) when the merge started.
- Local integration branch: `merge-upstream-263`. Merge commit: `cb6c511b05`.
- Runtime: Bun 1.4.4, unchanged.

The upstream-owned `packages/ui`, `packages/tui`, `packages/sdk`, `packages/ai`, `packages/ai-rs` and
`packages/desktop` trees match the integrated upstream revision exactly. Upstream deleted `packages/app`,
`packages/session-ui`, `packages/gui-plugins` and `packages/stories`; they are gone here too. The 6,783 objects of the
target that the `blob:none` clone lacked were fetched in one batch before merging.

Why now: this range brings audio and video as model input (audio on OpenAI's Responses API, audio and video files in
the Read tool, media type detection by content, the media budget of a model request, attachments in the blob store
behind `media_blob`) and the GPT-6.3 Astra work (its system prompt, the `persistent` variant, a pooled WebSocket
transport, async tools in `packages/ai`).

### Integration points

- Twenty-two conflicts. Unions: `package.json` (upstream's patches plus `@expo/serve-sim`), `bun.lock` (upstream's,
  then `bun install`), `core/src/job.ts` (`backgrounded` beside upstream's `collect` and `deliver`),
  `core/src/session.ts` and `core/src/session/store.ts` (`scan`), `core/src/plugin/host.ts`,
  `plugin/src/{effect,promise}/session.ts`, `plugin/src/effect/plugin.ts`, `plugin/src/promise/adapter.ts`,
  `core/test/plugin/{host,fixture}.ts`, and the `Generate` stubs of `core/test/{generate,tool-image-generate,
  tool-media-target-environment,tool-video-generate,video-generation}.test.ts` (`textStream` beside upstream's `speech`
  and `transcription`). `plugin/src/message.ts` was added on both sides: it carries upstream's hook `Message` type and
  the custom `MessagePage` re-export.
- Two customizations took upstream's side in the merge commit because upstream rewrote the code under them, and were
  reapplied in follow-up commits of the same branch: Antigravity's direct tools on upstream's tool selection
  (`a0f02d2225`, `core/src/session/context.ts`) and the idle wake check on upstream's coordinator
  (`3528dac8a1`, `core/src/session/{run-coordinator,execution}.ts`, with `core/test/subagent-report.test.ts`;
  the join restart case in `1ecaf949b4`). Their current shape and the
  comparison with 2.6.3 are in "Remaining customizations" above.
- Upstream's code replaces custom code in one place: the plugin context's `session.form.reply`. Upstream now has
  `session.form` (`list`, `create`, `get`, `reply`, `cancel`), resolved in the session's Location with the same
  ownership check, so the custom `reply` is removed from the host, both SDK surfaces and the adapter; the custom plugin
  calls upstream's.
- `Generate.textStream` merged cleanly beside upstream's `transcription` and `speech`; behavior is unchanged. The
  direct-tools test follows upstream's new Code Mode catalog, which lists namespaces instead of tool paths. Custom
  tests use upstream's `AIError.Network` (the reason classes moved under `AIError`) and add `blocks` to stubbed MCP
  call results.
- Clean merges in custom files, checked by reading upstream's change and the result: `core/src/generate.ts`,
  `core/src/mcp/{oauth,pool}.ts`, `schema/src/mcp.ts`, `core/src/integration.ts`, `core/src/config/variable.ts`,
  `server/src/process.ts` (`PrivateEnv.load()` still runs first), `server/src/handlers/{mcp,rpc,shell}.ts`,
  `core/src/config/plugin/skill.ts` (unchanged upstream), `core/src/session/family.ts`, `AGENTS.md`.
- Generated: `openapi.json`, the Client types and the Rust client's generated types differ from upstream only by
  `slash` and `authorization_params`. `bun run generate` in `packages/client` now also writes the Rust client's files
  under `packages/cli-rs` and runs `rustfmt`.
- Web UI: upstream replaced `packages/app` with Rune Web, a WebAssembly and WebGPU bundle compiled from
  `packages/desktop` with a Rust toolchain, and the CLI build embeds that bundle or needs `--skip-web-ui`.
  `custom:prepare` no longer typechecks `packages/app` and does not build the bundle. Decided by Alexandre on
  2026-12-18: the production release has no web UI, because he does not use the web and the native apps, the API and
  the TUI do not depend on it; embedding a prebuilt bundle stays an explicit option (`docs/custom-macos.md`, "Web
  app"). The Rune Web bundle was never built or tested here. The sandbox and the source server serve a bundle only
  when one was already built.
- Server authentication (no upstream-owned file changed; the custom 4096 proxy follows the server): upstream no longer
  expires session tokens (valid until the password changes), no longer signs anyone in by cookie, and opens a machine
  file read to a signed ticket. The proxy accepts a session token whatever its timestamp and ignores cookies; it does
  not open the machine file, machine link and browser tunnel routes without credentials, which the native apps do not
  use.
- Behavior that arrives with the merge and that the operator or the native apps may notice:
  - Flags are on by default only in `local` and `dev` builds; the custom release's channel is `custom`, so
    `media_blob`, `session_asset`, `subagent_join`, `full_codemode`, `mcp_apps` and `machines` stay off unless the
    configuration turns them on.
  - An automation's run reaches its session as a `synthetic` message with a `description` and
    `metadata.source = "automation"`, no longer as a `user` message (#71388).
  - Reading a message while its reply streams returns the text received so far instead of an empty part (#68097).
  - The default subagent depth is 2. Automation endpoints gain `PATCH` and a manual run.
  - Nine migrations, among them `artifact` (rows move out of `kv`), `session_media_blobs`, `session_asset`,
    `env_secret`, `codemode_repl` and `automation_timeout`. Earlier releases read artifacts from `kv`, so a rollback
    after activation is not database-compatible for artifacts: restore a backup taken before activation. The
    production database was not inspected.

### Validation

- Root `bun run check` passes (lint with warnings only; typecheck of the 36 tasks); `check:generated` in
  `packages/protocol` passes; `bun run generate` in `packages/client` leaves only the two Rust client files above
  changed, which are committed; `bun run custom:upstream-check` passes against `8ab0a0bf70` (99 upstream-owned files
  changed, all listed).
- Suites per package on the Mac (macOS 27.2.1, Apple silicon), in a clean environment (`env -i` with an empty `HOME`,
  `TMPDIR`, an empty `AZURE_CONFIG_DIR` and a minimal `PATH`): AI 2,784, Schema 110, Protocol 17, Client 295, Plugin
  20, Util 226, SDK 61 and CLI 577 (9 skipped) pass with no failure.
- Core, last of three full runs: 9,316 pass, 29 skipped, 13 failures, all `GitLabPlugin OAuth` cases that find local
  port 8080 held by OrbStack; the file passes alone (16), and the same 13 fail in the full suite of the custom parent `5babae2ee1` in the same
  environment (8,363 pass, 27 skipped). The first run also failed
  `Worktree > refresh ignores existing directories that are no longer git checkouts`, whose test and source equal
  upstream's and which passes alone three times out of three, and the join restart case fixed afterwards. In the
  second run one of the three shards ended in a Bun segmentation fault (`bun.report/1.4.4/Mt138afee6…`) and reported
  no totals; it did not repeat.
- Server: 299 pass, 1 skipped, 1 failure, upstream's new `resumes a running video job in ServerProcess.start with the
  route services` (`server/test/video-restart.test.ts`), which times out after attempting a request to
  `opencode.ai/inference`. It fails the same way on an export of `8ab0a0bf70` with no custom code.
- The custom plugin: 603 pass, 3 skipped, 6 failures in two of three runs, the same six as on the custom parent
  `5babae2ee1` in the same environment: the headless Chrome case, three `playwright-cli sessions` cases, the attached
  `playwright-cli` case and `a machine without xcrun has no simulators`. They depend on the Mac's own Chrome,
  Playwright sessions and simulators. In the first run `serves one persistent snippet catalog across Locations` also
  hit its 5 s timeout; alone it passes three times out of three, in 1.3 to 1.9 s (1.2 s inside the parent's suite).
- The exit-condition tests of "A wake with nothing to promote" were run against upstream's `run-coordinator.ts` and
  `execution.ts` before reapplying the patch: both still fail. The direct-tools case fails without the reapplied
  `context.ts`.
- Build as `custom:prepare` does, by hand into a temporary directory with isolated `HOME` and XDG directories, from
  `1ecaf949b4`: `git archive`, frozen install, typecheck of CLI and the custom plugin, plugin build, `script/build.ts
  --single --skip-install --skip-web-ui` with the `custom` channel, `--version`, `--help`, `custom-parser-smoke.ts`
  and the bundled `custom-plugin.ts`. The binary, without the custom plugin, served `/api/info`, `/api/project`,
  `/api/skill` (with `slash` from frontmatter), `/api/mcp` and `/api/experimental/flag` (every listed flag off) with
  200 on a free loopback port, its own database and configuration; no credentials answers 401 and `/` answers 404.
- `custom-smoke.ts`, on 2026-12-18 at `af16fe5566`. It still looked for the former web app's `/_assets/` in the
  page and so failed on every 2.6 binary; it now checks the web UI as the release chose it (`docs/custom-macos.md`,
  "Isolated source development"). With a binary built `--skip-web-ui`, declared then with a variable that the later
  default made unnecessary, every step
  passes: the parser smoke, the macOS bundle signed with the smoke's own temporary keychain, the bundled plugin (484
  modules, 0.71 MB), sealing and publication, `serve --service` on a free port with its own state, matching CLI and
  server versions, the managed-service registration, the plugin RPC save, list and invalid-input rejection, 404 for
  the page, and the release's file list. With a binary that embeds a stand-in bundle (upstream's page and empty
  start files, not a Rune Web build) and `OPENCODE_WEB_DIR`, it passes with the page and the start files served.
  Each binary fails under the other choice. The smoke then stopped when neither was set; since the decision above it
  expects a release without the web UI.
- The custom plugin's tests no longer read the developer's global directories: a server started on a database file
  imported the legacy `auth.json` of the data directory, and with an `opencode` key there it reached for
  `opencode.ai/console` and failed (`server-voice`, `server-snippets` and `server-worktrees` from a shell with the
  real `HOME`; the clean environment above has none). `serves custom worktree deletion while preserving native
  routes` still fails wherever `git` answers in another language: with no `LANG` or `LC_ALL`, Homebrew's git on this
  Mac answers in Portuguese, and both the core and the plugin recognize "needs force" by git's English message. It
  passes with `LC_ALL=C` or with the system's git first on `PATH`, as in the clean environment above, and fails the
  same way on the custom parent `5babae2ee1`. The production server runs without `LANG` and with Homebrew first on
  `PATH`; whether to fix the recognition or the server's environment is open.
- Not done: `custom:prepare` itself (it requires the `custom` branch); a Rune Web build and a release that embeds
  it; a sandbox check with the native apps; the native-app check of the MCP exit condition in
  `docs/upstream-overrides.md`; the Windows and Linux legs. Real audio requests through `llm-proxy` (m4a, mp3 and wav
  attachments, and the audio of videos) were made afterwards with the video tool, from a server of this code with
  the custom plugin loaded; the plugin's `docs/video.md` has them.

## V2 integration — 2026-12-04

### Baselines

- Custom parent: `e6f2120413`.
- Integrated upstream: `00599646774b196de659281e73d2072e8eb85358` (`upstream/dev`, source of the published 2.4.4
  `latest` release, `metadata.github.sha` on 2026-12-04; 970 commits after `de291ab7b`). `upstream/dev` was 183 commits
  ahead (`a29add523a`) when the merge started; those are not integrated.
- Local integration branch: `merge-upstream-244`. Merge commit: `8d8cd27814`.
- Runtime: Bun 1.4.4, unchanged.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, `packages/gui-plugins`, `packages/stories`,
`packages/tui`, `packages/sdk` and `packages/ai` trees match the integrated upstream revision exactly.

### Integration points

- Sixteen conflicts. `server/src/handlers/{mcp,shell}.ts` take upstream's `Effect.fnUntraced` and keep
  `Plugin.awaitActivation`. `core/src/session/store.ts`, `core/src/plugin/host.ts` and `core/test/plugin/fixture.ts`
  are import unions; the host's `session.update` archive is upstream's (#61036). `core/src/job.ts` keeps upstream's
  `completeBackground(notificationID, wakeParent?)` and the custom `backgrounded`.
- Three customizations took upstream's side in the merge commit because upstream rewrote the code under them, and were
  reapplied on the new code in follow-up commits of the same branch: Antigravity's direct tools on upstream's tool
  policy (`c6964c10b9`), the idle wake check on upstream's inbox boundaries (`e32f68bc56`, tests in `414bf5f121`) and
  the compatibility skill watcher on upstream's `skill.ts` (`6c7cb5b358`). The two custom MCP OAuth tests moved to
  upstream's new harness (`020ef506ec`). Their current shape and the comparison with 2.4.4 are in "Remaining
  customizations" above and in `docs/upstream-overrides.md`.
- Upstream's code replaces custom code in three places. `core/src/tool/plugin/opencode.ts` equals upstream: upstream
  picks the worktree hint from the tools present in the request, so the custom placement of the hint is gone, and the
  session tools are now `opencode.session.move` and `opencode.session.rename`. `core/src/config/plugin/compatibility.ts`
  is deleted, as upstream did (#67214). The measured context fix is removed (next item).
- `session.update` honoring `archived` in the plugin host is no longer a customization: upstream fixed its host
  (#61036), which was that item's exit condition, so it left "Plugin context extensions". `core/src/plugin/host.ts`
  stays listed for the other extensions.
- Measured context (retired in the 2.4.4 integration): upstream now stores message tokens sized to the final
  inference's prompt (#67833, #67758), so compaction no longer measures cumulative consumption of multi-iteration
  responses. The custom `tokens.context` field and the AI-side final-iteration output (`e6f2120413`) were removed; its
  ten files and `client/src/effect/api/api.ts` equal upstream again. Known residual, accepted: output of earlier
  iterations of the same response is still counted, which can trigger compaction slightly early, never late. Native
  clients fall back to the sum of message tokens.
- `Generate.textStream` runs on upstream's `AI.Service` (#67658) and matches `text-delta` stream events (#67655);
  behavior is unchanged.
- Private environment: `{env:NAME}` is resolved in `replaceEnv` of `core/src/config/variable.ts`, which upstream's
  `substituteEnv` and the `{file:}` path both use, so `PrivateEnv` covers both.
- MCP OAuth: `withAuthorizationParams` sits beside upstream's issuer helpers; `connectProvider` reads the config from
  `input.target`. `core/src/mcp/pool.ts` adds `authorization_params` to the connection fingerprint, which upstream
  requires to cover every `OAuthConfig` key; changing the parameters reconnects the server.
- `request.pending` in the plugin host lists Locations through `LocationServiceMap.keys` (the `rcMap` is no longer
  exposed).
- Upstream removed the `awaitPlugins` helper and the "Temporary exception" of "Plugin Loading" in `AGENTS.md` (#63814):
  no upstream handler waits for plugins anymore. The merged `AGENTS.md` carries upstream's section unchanged; the three
  local waits (`mcp`, `shell.create`, `rpc.call`) remain the documented exceptions of "Plugin.awaitActivation" above.
- Browse 0.3.0 and the custom plugin (no upstream-owned file; recorded here because it landed on this branch): since
  0.2.0 the relay refuses input on a tab while one of its handoffs waits. The plugin now runs `handoff` itself (its
  own card, the same results) and rewrites browse's "try first" CAPTCHA guidance into an immediate handoff
  (description, notice, system instruction). Details: `packages/plugin-app-custom/docs/browser-handoff.md`.
- Generated: `openapi.json` and the Client types differ from upstream only by `slash` and `authorization_params`;
  `core/src/plugin/skill/opencode/api/skill.md` carries `slash` in `Skill.Info`.
- Test adaptations: `textStream` stubs in `core/test/{tool-media-target-environment,tool-video-generate}.test.ts`;
  custom Core tests provide `Automation`, `PushList`, `PushSender`, `Environment` and `EnvironmentHost`; custom plugin
  tests pass `tool` in `Tool.Context` and a mode to `CodeModeTool.create`.

### Validation

- Root `bun run check` passes (lint with warnings only; typecheck of the 38 tasks); `check:generated` in
  `packages/protocol` passes; `bun run custom:upstream-check` passes against `0059964677` (95 upstream-owned files
  changed, all listed). `git diff --check` of the custom changes against `0059964677` is clean; against the custom
  parent it reports only whitespace in files that equal upstream.
- Suites per package on this Linux host, in a clean environment (`env -i` with an empty `HOME`, `TMPDIR` and `PATH`):
  AI 2,354 pass (29 skipped), Schema 101, Protocol 17, Client 294, Plugin 40, Util 157 and Server 240 (one skipped)
  pass; Core 8,063 pass, 339 skipped, 1 failure, "preload isolates Global.Path when bun test runs without
  script/test.ts", which is this host's `bun` (a wrapper of the opencode binary), not the merge.
- After the follow-up commits of the branch (the held-watch skip, the resume that joined a skipped wake, the report
  test on the production path, the browse handoff in the plugin): Core `session-run-coordinator`, `session-execution`,
  `subagent-report` and `config/skill`, 111 pass; the full Core suite above was not rerun.
- The custom plugin suite: 593 pass, 15 skipped, 4 failures, all present on the custom parent `e6f2120413`: "a push
  that does not fit drops the rows' current item before any row or title", "serves custom app RPCs from the same
  Location plugin over HTTP" and the two `serve-sim` cases (`@expo/serve-sim` is `arm64`-only and is not installed on
  this x86_64 host).
- Not done (Mac only or out of scope): the release build and `custom-smoke.ts`, a sandbox check with the native apps,
  and the native-app check of the MCP exit condition in `docs/upstream-overrides.md`.

## V2 integration — 2026-11-22

### Baselines

- Custom parent: `7a10fefbc4`.
- Integrated upstream: `de291ab7b1c6e2ea6a3dd2faffeb40967c02f537` (`upstream/dev`, source of the published 2.3.2
  `latest` release, `metadata.github.sha` on 2026-11-22; 192 commits after `73abe63ac`). `upstream/dev` was 303 commits
  ahead (`23fd3da786`) when the merge started; those are not integrated.
- Local integration branch: `merge-upstream-232`.
- Runtime: Bun 1.4.4, unchanged.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, `packages/gui-plugins`, `packages/stories`,
`packages/tui`, `packages/sdk` and `packages/ai` trees match the integrated upstream revision exactly.

Why now: 2.3.2 carries #64542 and #64544, which send the system prompt as a leading `developer` input item on every
Responses route (`lowerConversation` in `packages/ai/src/protocols/open-responses.ts`, also used by `/compact`)
instead of the top-level `instructions` field, which GPT-6.2 never caches. The `llm-proxy` provider uses
`@opencode/ai/providers/openai/responses`, that is `OpenAIResponses.route`, so its requests now start with the
`additional_tools` item (only on models whose `capabilities.tools.updates` include `add`) and then the system prompt as
`developer`, with no `instructions`. Custom code does not touch `packages/ai`, `core/src/session/affinity.ts` or
`core/src/session/model-request.ts`, so there was nothing to reconcile there.

### Integration points

- Conflicts: `core/src/generate.ts` (upstream's video jobs, #64140, and a reformatted model resolution: `chatModel`
  keeps upstream's formatting and the `LLMEvent` import joins upstream's import list), `plugin/src/effect/plugin.ts`
  (upstream now omits `video` from the plugin's `experimental.generate`; the custom type is that plus `textStream`) and
  `server/test/schema-error.test.ts` (both imports).
- Upstream's new `core/test/video-generation.test.ts` and `server/test/video-generate.test.ts` stub `Generate.Service`
  without `textStream`; both gain `textStream: () => Stream.die("unused")`, as the other stubs (listed above).
- Clean merges in custom files, checked by reading: `core/src/job.ts` (upstream's `BlockingParent` and Code Mode
  recovery next to the custom `backgrounded`), `core/src/session/execution.ts` (see "A wake with nothing to promote"),
  `core/src/session/store.ts` (case-insensitive title search with `GLOB`, #64259; `session.scan` untouched),
  `server/src/process.ts` (`Schedule` became `Automation`, #64160; `PrivateEnv.load()` still runs first),
  `plugin/src/{effect,promise}/session.ts`, `AGENTS.md` (upstream's flag wording) and `bun.lock` (`bun install
  --frozen-lockfile` passes). `packages/protocol/openapi.json` passes `check:generated` and `bun run generate` in
  `packages/client` leaves the generated files unchanged.
- Behavior that arrives with the merge and that the operator or the native apps may notice: the system prompt as a
  `developer` message on Responses (above); experimental schedules become automations, and the migration
  `20261116043204_automation` drops the `schedule` table, carrying over only ungated, uncounted live schedules (the
  database of the host-6 server had none, read-only check on 2026-11-22). Earlier releases still read `schedule`, so
  after this migration a rollback is not database-compatible: restore the backup taken before activation; background compaction runs by default (#64290); Code Mode
  changes sit behind the opt-in-only `full_codemode` flag; CLAUDE.md is read where no AGENTS.md exists (#64474,
  #64533); the read, webfetch and websearch tools return simpler structured output (#64361, #64534, #64471); GPT 6.2
  Sol and Astra join the ChatGPT model list (#64508).

### Validation

- `bun install --frozen-lockfile`; `bun typecheck` in Schema, Util, Protocol, Plugin, AI, Core, Server, Client, CLI,
  SDK, TUI, App and the custom plugin; `check:generated` in `packages/protocol`; root `bun run lint` (warnings only);
  Prettier on the resolved files; `bun run custom:upstream-check` after the merge commit.
- Targeted suites in a clean environment (`env -i` with an empty `HOME`, `TMPDIR`, `PATH`, `LC_ALL=C`): AI Responses,
  compaction, conversation-lowering, tool-update and recorded cache cases, 324 pass; Core `generate`,
  `tool-image-generate`, `video-generation`, `session-execution`, `subagent-report`, `session-move`, `job`,
  `session-scan`, `session-family`, `config/skill`, `mcp-oauth`, `plugin/{pending,session-controls}`,
  `config/config` and `integration`, 288 pass; Server `generate`, `schema-error`, `video-generate`, `mcp` and `shell`,
  10 pass; Schema `session-scan` and `session-message-page`; Util `private-env`. The custom plugin suite: 928 pass, 15
  skipped, 2 failures, both in `resources-ios-simulator.test.ts` because `@expo/serve-sim` is `arm64`-only and is not
  installed on this x86_64 Linux host (environment, not the merge).
- A throwaway compile of a `gpt-6.2-astra` request through `@opencode/ai/providers/openai/responses` with the
  `llm-proxy` settings shows no `instructions` and the system prompt as the first `input` item, `role: "developer"`.
- Build as `custom:prepare` does, into a temporary directory: plugin build, `script/build.ts --single --skip-install`
  (Linux x64, embedded `packages/app`), `--version` and `--help`, and the bundled `custom-plugin.ts`. The binary served
  `/api/project`, `/api/skill` and `/api/mcp` with 200 on an isolated port, home and database.
- Not done (Mac only or out of scope): the macOS release build and `custom-smoke.ts`, the iOS simulator resource tests,
  a sandbox check with the native apps, and a real request through `llm-proxy` measuring cached tokens.

## V2 integration — 2026-11-13

### Baselines

- Custom parent: `60af2f8144`.
- Integrated upstream: `73abe63ac23224d88e739e7028882e547ef65a79` (`upstream/dev`, source of the published 2.3.0
  `latest` release; 1,076 commits after `79349e840`). `upstream/dev` was 34 commits ahead (`083e3114a5`) when the merge
  started; those are not integrated.
- Local integration branch: `merge-upstream-230`.
- Runtime: Bun 1.4.4, unchanged.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, `packages/gui-plugins`, `packages/stories`,
`packages/tui`, `packages/sdk` and `packages/ai` trees match the integrated upstream revision exactly. The 74,102
objects of the target that the `blob:none` clone lacked were fetched in one batch before merging.

### Integration points

- Conflicts: `package.json` (upstream's patches plus the `@expo/serve-sim` patch), `bun.lock` (upstream's, then
  `bun install`), `core/src/{generate,job,mcp/oauth,plugin/host,plugin/skill}.ts`, `plugin/src/effect/plugin.ts`,
  `plugin/src/promise/adapter.ts`, `core/test/{mcp-oauth.test,plugin/fixture}.ts`.
- `core/src/mcp/oauth.ts`: upstream rewrote `connectProvider` (#62827, #63012: one selected credential, an
  `AuthProvider` with `token`/`onUnauthorized`, shared refresh). The custom pre-registered-client rule is ported onto
  it: with `oauth.client_id` and no OAuth credential, `token()` throws `UnauthorizedError`, so the server reports
  `needs_auth` before any request. `withAuthorizationParams` is unchanged. The custom test is rewritten on upstream's
  harness; the four upstream tests of the old provider that the conflict held are dropped, as upstream did.
- `core/src/generate.ts`: `textStream` builds its request with `ai.request` and no longer maps the removed
  `provider-error` event (#60812); its test is removed, and "does not retry a streamed call" covers the failure.
- `core/src/job.ts`: the custom `backgrounded` sits next to upstream's subagent report methods. Upstream's
  `backgroundJobs` (`JobList`, #60698) lists similar data and is a candidate to replace `backgrounded`; not done here.
- `core/src/plugin/host.ts`: `permission.get` uses upstream's `sessionPermission`; `permission.reply` keeps the
  session's Location. `mcp.callTool` fills `server` and `tool` from its input, since upstream's result dropped them.
- `plugin/src/promise/adapter.ts`: the unload abort runs before the cleanup, which now runs only when it is a function
  (upstream).
- `server/src/handlers/rpc.ts`: `rpc.call` keeps `Plugin.awaitActivation`, removed upstream (#63040); see
  "Plugin.awaitActivation" above.
- `core/src/session/run-coordinator.ts`: see "A wake with nothing to promote starts no execution" above.
- Custom tests follow upstream signatures: `PluginHost.make(plugin, pluginID)`, `CodeModeTool.create(…, permission)`,
  the `Mcp.Interface` event members and `McpPool` for `Mcp.layer()`; `waitForCodeModeTool`, removed upstream, is local
  to `tool-opencode-session-read.test.ts`.
- Upstream moved the docs from `services/www` to `services/site`; the custom plugin sections moved with the files.
- Behavior that arrives with the merge and that the native apps may notice: subagents always run in the background
  (#63382), fewer endpoints wait for plugins (#62796, #63040), `/api/*` refuses disallowed origins and serves files as
  sandboxed downloads (#62422).

### Validation

- `bun install --frozen-lockfile`, `bun typecheck` in Schema, Util, Protocol, Plugin, Core, Server, Client, CLI, SDK, TUI
  and the custom plugin, `check:generated` in `packages/protocol` and root `bun run check` pass.
- Suites per package in a clean environment (`env -i` with `HOME`, `TMPDIR`, `LC_ALL=C`, `PATH`, an empty
  `AZURE_CONFIG_DIR`): Schema 95, Util 147, Protocol 14, Client 262, Plugin 39, SDK 40, CLI 475 (nine skipped) and
  CodeMode 1,641 pass; Core 7,473 pass, 26 skipped, 11 failures, all GitLab OAuth (port 8080 held by OrbStack).
- Server and the custom plugin need an empty `HOME` in this revision: with the real one, tests that boot a server pick
  up the user's OpenCode Console login and the network guard fails them (`test attempted network request: GET
  https://opencode.ai/console/api/v2/config`; 51 Server failures, and `session-move.test.ts` "applies a move
  immediately when the source directory no longer exists" in Core when run alone, also with upstream's
  `run-coordinator.ts` and `execution.ts`). With an empty `HOME`: Server 132 pass (one skipped); custom plugin 546 pass,
  three skipped, four failures not caused by the merge: the two real-Chrome cases of `resources-chrome.test.ts` pass
  with the real `HOME` (13 pass), `server-snippets.test.ts` passes alone, and `resources.test.ts` "a machine without
  xcrun has no simulators" fails under `env -i` because `Bun.spawn` keeps the initial `PATH` (plugin source and test
  are untouched by the merge; not rerun on the parent).
- Caused by the merge and fixed in it: five `SubagentReport settlement` cases (the idle-wake patch) and nine custom
  plugin RPC cases (`rpc.call` no longer waited for plugins).
- Not done: a compiled artifact, the smoke script and a check on an isolated sandbox with the native apps.

## V2 integration — 2026-10-29

### Baselines

- Custom parent: `c5ca26def` (`chore: remove the custom web app`).
- Integrated upstream: `79349e840ffe16c7bdad8cb86638c2ef929e0843` (`upstream/dev`, source of the published 2.2.1
  `latest` release; 1,074 commits after `d4a6223d0`). `upstream/dev` had moved on to `b2bd02ee7` when the merge
  started; those later commits are not integrated.
- Local integration branch: `merge-upstream-221`.
- Runtime: Bun 1.4.4 (#58087). Preparing a release from this revision needs Bun 1.4.4 as the `bun` that runs the
  `custom:*` commands; see `docs/custom-macos.md`.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, `packages/gui-plugins` (formerly
`gui-extensions`), `packages/stories` (formerly `storybook`), `packages/tui`, `packages/sdk` and `packages/ai` trees
match the integrated upstream revision exactly. With the custom web app gone, no upstream UI work needs porting.

The 374 blobs of the target tree that the `blob:none` clone lacked were fetched in one batch with
`git fetch upstream --filter=blob:none --stdin` before merging.

### Integration points

- Root `package.json` is upstream's plus the `custom:*` scripts and the `@expo/serve-sim` patch. `script/publish.ts`
  (#59046) and the committed `services/www` OpenAPI copies (#58593) are deleted, as upstream did.
- Typechecking moved to `bun check` (TypeScript 7.1 through `@typescript/native`). `plugin-app-custom` follows
  upstream's package pattern: `typecheck` runs `bun check --no-script -p tsconfig.test.json` and `typecheck:tsc` runs
  `tsc`; `@typescript/native-preview` is replaced by `@typescript/native`. Its test config widens `rootDir` to `..`,
  because the tests import core test helpers, and `declaration` is off: only the release bundle and the sandbox load
  `dist`, as JavaScript, and `tsc` now rejects the non-portable inferred types of `master/inventory.ts` when emitting
  declarations (TS2883). `custom-release.ts` stops preparation before building when the running Bun does not satisfy
  the root `packageManager`.
- Native session archiving (#53759) replaces the custom core archive. Upstream's `session.archived` event has the
  same type, version and payload as the custom one, so stored custom events replay unchanged; the custom event
  definition, projection, message-updater case, event-manifest entry, Solid client case and `Session.archive` are
  removed. Upstream's projection sets `time_updated` to the archive time, where the custom one kept it. The plugin
  host's `session.archive` keeps the custom contract (stop first): it interrupts the session, waits for idle and then
  calls upstream's `Session.archive`. It no longer closes the model transport explicitly; the transport's idle timeout
  closes it. The custom `Session.archive` cases of `session-remove.test.ts` are dropped in favor of upstream's
  `session-archive.test.ts`, and `test/plugin/session-controls.test.ts` covers the stop-first host behavior.
- `Session.list` is upstream's paginated list (#56205, default limit 50) plus the custom `scan`. The iOS app and the
  custom plugin pass explicit limits or use `scan`.
- `packages/core/src/location-activity.ts` takes upstream's version: #57274 keeps Locations with an active execution or
  a running background job alive, which covers the custom `82615eb0f` (keep Locations alive while a question or
  permission waits), so the custom check is removed and the four upstream `LocationActivity eviction` cases that
  rejected it no longer apply to custom code.
- `packages/core/src/config/plugin/compatibility.ts` and `packages/server/src/handlers/mcp.ts`: see their entries in
  `docs/upstream-overrides.md`.
- `packages/server/src/handlers/message.ts` takes upstream's handler, with its opt-in media references (#59103). The
  custom `MessagePage.Cursor` stays in `packages/schema` for `custom.transcript`; the server test that pages with a
  shared cursor keeps both encodings compatible.
- `packages/core/src/session/runner/retry.ts` takes upstream's `ModelRetry` policy and keeps the custom frozen `http`
  metadata in the `retry` hook event. `packages/core/src/aisdk.ts` and `packages/cli/test/service.test.ts` take
  upstream's versions; their custom differences were merge residue or an equivalent isolation fix.
- The plugin SDK picks `wait` and `instructions` from the experimental session API (#59072, #56550) next to the custom
  `active`, `view`, `form.reply`, family, `scan` and `archive` members, in both the Effect and Promise domains and the
  adapter. The Promise MCP editor uses Effect's `Types.DeepMutable`, as upstream.
- Upstream split the plugin guide: the Promise reference moved from `build/plugins/index.mdx` to `server.mdx`. The
  custom sections (session scan, live pending requests, archive, storage `update`/`adoptLegacy`, retry HTTP metadata,
  the model-hook options type) move with it. The stale custom "Revert planning" section is not carried over: no
  `revert.plan` hook exists in the code.
- Core test fixtures: `makePluginTestLayer` takes upstream's signature (a `generate` layer, offline models always) with
  the custom `SessionFamily` node, so the custom `OfflinePluginTestLayer` is gone and custom tests use
  `PluginTestLayer`. The test host's storage defaults now merge partial overrides, so upstream tests that pass only the
  native storage methods type-check. Custom tests add `InstructionEntry.node` (now required by the plugin host), the
  MCP `attach` member, upstream's `retryAfterMs` in the retry error, and the moved `@opencode/ai/effect` and
  `@opencode/ai/route` imports. Upstream's `permission.test.ts` JSON-encoding case expects the custom `created` field.
- The custom watch fixture filters `event.subscribe` by type, as the plugin event domain now does (#58864).
- Under Bun 1.4.4, serve-sim's config message can arrive one tick after `connect` resolves on admission; the iOS
  simulator input-channel test waits for it. Production is unaffected: `relay` reads the current config and `stream`
  subscribes to later ones.
- Regenerating the Client from source restores the custom types; the Protocol OpenAPI document differs from
  upstream's only by the custom `slash` and `created` fields.

Shared implementation overlap against the fixed upstream baseline, measured with the command of the 2026-09-17 beta
integration using `79349e840`: **42 modified upstream files, 639 added lines, 30 removed lines** (47, 732 and 59
against `d4a6223d0` before this merge).

### Validation

- `bun.lock` is regenerated with Bun 1.4.4 from upstream's lockfile; frozen installation and root `bun run check` pass.
- Suites ran per package in a clean environment (`env -i` with `HOME`, `TMPDIR`, `LC_ALL=C`, an empty
  `AZURE_CONFIG_DIR` and no inherited `OPENCODE_*` or `XDG_*` from the live server). After the merge, with Bun 1.4.4:
  Schema 93, Util 135, Protocol 10, Client 242, Plugin 39, SDK 39, CLI 400 (nine skipped) and CodeMode 1,473 pass;
  custom plugin 287 (two skipped, one failure); Server 120 (one skipped, one failure); Core 7,033 (23 skipped,
  12 failures). The custom parent `c5ca26def` with Bun 1.4.2 in the same environment: Schema 72, Util 95, Protocol 9,
  Client 230, Plugin 11, custom plugin 288 (two skipped) and CodeMode 1,398 pass.
- Failures not caused by the merge:
  - Core GitLab OAuth (11): port 8080 is held by OrbStack. Core `Core test environment > isolates global home and XDG
    roots`: fails identically on the parent.
  - Server `serves custom app RPCs from the same Location plugin over HTTP` and the custom plugin's Chrome resource
    case `a phone page shrinks frames while a finger scrolls…`: fail only in the full-suite run and pass alone on both
    revisions.
  - The first full runs of both revisions coincided with a load average of 250–650 on 16 cores; their extra failures
    (Formatter, ShellTool, LocationServiceMap, watcher, Session.move and timeouts) passed when the 21 affected Core
    files and the Server, CLI and custom plugin files were rerun one by one on a calm machine, except the cases above.
- Two failures were caused by the merge and are fixed in it: upstream's `permission.test.ts` JSON-encoding case lacked
  the custom `created` field, and the iOS simulator input-channel test assumed the config message arrives before
  `connect` resolves, which Bun 1.4.4 no longer guarantees (the same test passes with Bun 1.4.2 on both revisions and
  fails with Bun 1.4.4 on both before the fix).
- Compiled artifact, built from `4fcd17a15` with Bun 1.4.4 (fixture evidence, not a prepared release): the plugin build
  and `script/build.ts --single --skip-install` pass; the 222,378,722-byte binary reports
  `opencode v0.0.0-custom.4fcd17a15…`. `script/custom-smoke.ts` on it passes the parser smoke, seals the release
  (221,642,726 bytes) and its temporary server answers health and the embedded web with 200 and passes the plugin RPC
  save, list and invalid-input checks.
- Real check on an isolated source sandbox (4177, credentials copied read-only from production, production untouched):
  `/api/info` reports the commit and the new `hostname`; the first `GET /api/mcp` on a new directory lists the
  configured servers; a prompt to `anthropic/claude-haiku-5-5` completes; `custom.transcript` `list` and `skills`,
  `custom.navigation` `list` and `custom.worktrees` `locate` and `available` answer; `custom.archive` on a session
  that is still generating interrupts it (`idle` with outcome `interrupted`) and archives it; `/api/event` streams
  `server.connected` and heartbeats; and upstream's 2.2.1 web app loads and lists the session at 1440×900.

## V2 integration — 2026-10-17

### Baselines

- Custom parent: `6fd186d98`.
- Integrated upstream: `d4a6223d017e17f1beaa91d3e6ecc6511c5132ad` (`upstream/dev`,
  source of the published 2.0.32 `latest` release; 1,669 commits after `5e73d5cb1`).
  `upstream/dev` had moved on to `a801306dd` when the merge started; those later
  commits are not integrated.
- Local integration branch: `merge-upstream-dev`.
- Runtime: Bun 1.4.2.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, and
`packages/tui` trees match the integrated upstream revision exactly. Upstream UI
work in this range is not ported; `docs/upstream-overrides.md` records, entry by
entry, what upstream changed in each ported area.

Every blob of the target tree was already present in the `blob:none` clone, so no
batch fetch was needed before merging.

### Integration points

- Effect moves from `4.0.0-rc.112` to `4.0.1` (#50231, #54198): `effect/unstable/*`
  imports become `effect/*` (`effect/unstable/httpapi` becomes `effect/http-api`) in
  the custom plugin, the custom source server, the app-custom mock server and the
  custom server tests; the custom plugin uses `Config.String`, and the message page
  cursor uses `Base64Url` and builds its value through `SchemaParser.make`, because
  4.0.1 no longer lets a static replace a cached `schema.make`.
- 4.0.1 drops `onExcessProperty: "preserve"`, so a migration reader would strip saved
  fields it does not name. App-custom persistence takes upstream's
  `Persistence.legacy` open structs for every struct level of its four migration
  readers (layout, settings, model selection, server projects), with the README and
  tests of #50231.
- `AGENTS.md` keeps the custom guidance and points upstream work at `dev` and
  `upstream/dev`; upstream's heading renames and test-skill note are taken.
- `turbo.json` takes upstream's generic `test` task, which replaces the per-package
  entries the custom packages had added. `script/publish.ts` takes upstream's beta
  handling. `.github/workflows/test.yml` takes upstream's sharded e2e matrix and
  points its app, service-worker and component legs at `packages/app-custom` and
  `packages/session-ui-custom`; Storybook keeps the custom packages.
- The vendored Drizzle Effect files, `packages/core/src/tool/plugin/opencode.ts` and
  `packages/util/src/{cross-spawn-spawner.ts,effect/app-node-platform.ts,observability.ts}`
  return to upstream: their only custom differences were import rewrites left by an
  earlier beta merge.
- `packages/server/src/handlers/message.ts` keeps the custom `MessagePage.Cursor`
  with upstream's `effect/http-api` import. The Client keeps the custom
  `session.archived` event case.
- `packages/server/src/handlers/mcp.ts` keeps the #54191 activation wait on top of
  upstream's import move; the handler and its test now equal the PR head.
- Core test fixtures: the plugin layer takes upstream's `makePluginTestLayer` with
  the custom `SessionFamily` node and an `extra` replacement list for the offline
  variant. The custom session-read test provides the `FileAccess` and `Permission`
  services that the upstream opencode tools plugin now requires for its worktree
  tools (#53981).
- SDK transport, promise and embedded tests take upstream's versions, which cover
  the same error tags and plugin readiness the custom edits had added.
- Client tests take upstream's API inventory and keep the custom checks that the
  Effect service stays free of Protocol and that `vcs.branch` lists branches.
- Regenerating the Client from source restores the custom types; the regenerated
  Protocol OpenAPI document differs from upstream's only by the custom `slash` and
  `created` fields, and is copied to `services/www`.

Shared implementation overlap against the fixed upstream baseline, measured with
the command below using `d4a6223d0`: **46 modified upstream files, 691 added lines,
50 removed lines**.

### Validation

- `bun.lock` is regenerated with `bun install` from upstream's lockfile; frozen
  installation, root lint and typecheck (`bun run check`), the app-custom e2e
  typecheck, the production builds of `packages/app-custom` and
  `packages/plugin-app-custom`, and Protocol's `check:generated` pass.
- Baseline on `6fd186d98` and result after the merge, same environment (`LC_ALL=C`,
  empty `AZURE_CONFIG_DIR`): Core 6,600 → 6,667 passed (23 skipped, 15 failures on
  both); Server 82 → 94 (one failure on both); CLI 364 → 376 (nine skipped); custom
  plugin 78 → 78; Client 224 (one failure) → 230; SDK 36 → 39; CodeMode 1,373 →
  1,398; Plugin 9 → 9; App-custom unit 1,356 → 1,357 (one skipped) and browser
  229 → 230 (five failures on both); Session-UI-custom 287 → 287; UI-custom
  143 → 143. Schema 72, Util 133 and Protocol 9 also pass after the merge.
- Failures not caused by the merge:
  - Core GitLab OAuth (11): port 8080 is held by OrbStack (`lsof` shows it
    listening on `127.0.0.1:8080`).
  - Core `LocationActivity eviction` (4): `82615eb0f` keeps Locations with pending
    questions alive; upstream did not change `location-activity.ts` or its test in
    this range, and the four tests pass with upstream's file.
  - Server `serves custom app RPCs from the same Location plugin over HTTP`: the
    shell exports `OPENCODE_LLM_PROXY_URL`, so the custom subscriptions plugin calls
    the real proxy, which the test guard blocks; it passes without the variable.
  - App-custom browser: the five known sidebar suites.
  - Client `exposes every standard HTTP API group`, failing on the baseline, passes
    now that upstream lists `integration.connect.external`.
- Real check on an isolated source server (port 4177, temporary runtime and XDG
  directories, no inherited `OPENCODE_*`): `/api/info` reports the commit and PID and
  rejects requests without the password; the first `GET /api/mcp` on two new
  directories already lists the configured servers; the `custom.snippets` RPC saves,
  lists and rejects invalid input; the custom web UI connects with the password and
  lists sessions at 1440×900 and 390×844, and opens a session with its MCP panel. A
  fresh tab also polls `/api/event` without credentials for the same-origin server
  it adds implicitly; the build of `6fd186d98` against the same server does the
  same, so it predates this merge.
- Compiled artifact, built from the `merge-upstream-dev` checkout at `3da358ef9`
  (fixture evidence, not a prepared release): the build steps of `custom:prepare`
  ran in the checkout with its `OPENCODE_CHANNEL`, `OPENCODE_VERSION`,
  `OPENCODE_DISABLE_AUTOUPDATE` and temporary XDG, `OPENCODE_CONFIG_DIR` and
  `OPENCODE_CUSTOM_HOME`. The typechecks of `packages/cli`, `packages/app-custom` and
  `packages/plugin-app-custom`, the plugin build and
  `script/build.ts --single --skip-install --custom` pass; the 172,956,402-byte
  binary reports `opencode v0.0.0-custom.3da358ef9…`, prints its help and passes the
  parser smoke. `script/custom-smoke.ts` on it bundles and seals the four-file
  release (172,243,771 bytes) and its temporary server answers health and the
  embedded web with 200 and passes the plugin RPC save, list and invalid-input
  checks.

## V2 integration — 2026-10-11

### Baselines

- Custom parent: `4c34a869d`.
- Integrated upstream: `5e73d5cb1f788637b1b3d5cf1298ea694cbad0c5` (`upstream/v2`,
  source of the published 2.0.26 `latest` release; 443 commits after `dd786c62a`).
  The 44 later `upstream/v2` commits, including the Effect 4.0.1 upgrade and #53641,
  are not integrated.
- Merged directly on `custom`.
- Runtime: Bun 1.4.2.

The upstream-owned `packages/app`, `packages/ui`, `packages/session-ui`, and
`packages/tui` trees match the integrated upstream revision exactly. Upstream UI
work in this range, including the move of GUI features into
`packages/gui-extensions` (#52369), is not ported; `docs/upstream-overrides.md`
marks the affected custom ports as `reconcile`.

The local clone fetches `upstream` with `blob:none`. The first merge attempt
aborted on a blob the lazy fetch could not obtain and left the tree partly
updated; fetching the 1,622 missing blobs of the target tree in one batch
(`git fetch upstream --filter=blob:none --stdin`) before merging avoids it.

### Integration points

- `@pierre/diffs` 1.5.1 (#51236) is a shared catalog bump, so its session-ui
  change is ported into `packages/session-ui-custom` (two-argument diff option
  types, `word-line` diffs, separator and annotation CSS, SSR fallback); see the
  #51236 entry in `docs/upstream-overrides.md`.
- `packages/core/src/filesystem.ts` takes upstream's streaming `read` (`File`) and
  keeps the anticipated #53641 `list` failure; `packages/util/src/path.ts` adopts
  the `upstream/v2` layout of #53641. Both files now equal `upstream/v2`.
- Skill frontmatter keeps the custom `slash` field alongside upstream's
  `disable-model-invocation` (#52747) and broader boolean parsing.
- Plugin docs keep `session.scan`/`archive` next to upstream's `update` (formerly
  `rename`), `move`, `compact`, `remove`, and `context`.
- The CLI web UI archive takes upstream's binary format (#53643–#53645) and keeps
  the `--custom` build of `packages/app-custom`. The web shell CSP keeps the custom
  blob frame/media/font sources and adds upstream's `worker-src 'self' blob:`.
- Storybook stays on the custom packages and does not load `gui-extensions` stories
  or the `ExtensionStory` wrapper. CI runs upstream's new component-test steps
  against `packages/session-ui-custom` and `packages/app-custom`.
- Root `lint` adopts upstream's ast-grep GUI-extension rules and SDK doc check;
  `bench:devex` stays on `packages/app-custom`.
- Core test fixtures: the plugin layer adds `Config.node` with a shared
  `configLayer` beside the custom `SessionFamily` and offline variant; the new
  policy fixture supplies the custom `mcp.callTool`; the session-read test handles
  upstream's blocked plugin load result; an unused import is removed for upstream's
  `noUnusedLocals`.
- Upstream desktop browser tests that #52369 removed are dropped with their custom
  stabilizations.
- Regenerating the Client from source restores the custom types (`slash`,
  `session.archived`, `session.permissions.updated`, `created`). The Protocol
  OpenAPI documents keep the merged text: regenerating also emits upstream drift
  (for example #52668's `LocationNotFoundError`) that upstream's committed document
  lacks.
- New database migration `20261007190000_azure_cli_external_credential` turns
  Azure CLI OAuth credentials into external references.

Shared implementation overlap against the fixed upstream baseline, measured with
the command below using `5e73d5cb1`: **59 modified upstream files, 723 added lines,
71 removed lines**.

### Validation

- `bun.lock` is regenerated with `bun install` from upstream's lockfile; frozen
  installation, root `bun run check`, and the custom web production build pass.
- Core 6,598 passed, 23 skipped; Server 79 (five skipped); CLI 364 (nine skipped);
  custom plugin 59; Client 224; SDK 36; CodeMode 1,373; Plugin 9; App-custom unit
  1,320 (one skipped) and browser 226; Session-UI-custom 251; UI-custom 114.
- Failures not caused by the merge:
  - Core GitLab OAuth (11): local port 8080 is held by OrbStack.
  - Core `Git trees` check-ignore and `Worktree` dirty-removal, custom plugin
    worktree cleanup (2) and the server's custom worktree route: Git prints
    localized (pt-BR) messages on this Mac. They pass with `LC_ALL=C`.
  - Server OpenAI OAuth port fallback (2–3) and the custom worktree route: the
    installed, signed-in Azure CLI makes upstream's Azure discovery (#50053,
    #53794) call `management.azure.com`, which the test guard blocks. With an
    empty `AZURE_CONFIG_DIR` and `LC_ALL=C` the Server suite passes completely.
  - Core `LocationActivity eviction` (4): `82615eb0f` (`fix(core): keep locations
    alive while awaiting user input`) intentionally keeps Locations with pending
    questions alive, which these upstream tests reject. `location-activity.ts` is
    unchanged by upstream in this range, and the tests pass with upstream's file.
  - Client `exposes every standard HTTP API group`: upstream's own test omits
    #53672's `integration.connect.external`; it also fails at `5e73d5cb1` and is
    not fixed on `upstream/v2`.
  - App-custom browser: the five known sidebar suites recorded on `4c34a869d`.

## V2 integration — 2026-09-28

### Baselines

- Custom parent: `d0eae5000`.
- Integrated upstream: `dd786c62af18b8f53c1eea1b30c5b53460ea9f6e` (`upstream/v2`,
  after the 2.0.18 release sync).
- Merged directly on `custom`.
- Runtime: Bun 1.4.2.

The upstream-owned `packages/app`, `packages/ui`, and `packages/session-ui` trees
match the integrated upstream revision exactly. The upstream UI work in this range
is not ported yet; `docs/upstream-overrides.md` marks the affected custom ports as
`reconcile`.

### Integration points

- `packages/core/src/tool/read-filesystem.ts`: take upstream's line-counting
  `makeTextPage` call (#51011) and keep the custom `Effect.die(new Error(...))`.
- `bun.lock`: regenerated with `bun install` from upstream's lockfile.
- Upstream removed the unused `SessionRunnerRetry.transient` (#51667); compaction
  now runs its own retry loop through `SessionRunnerRetry.policy`, which still
  carries the custom frozen HTTP metadata into the `session.retry` hook. The custom
  test for `transient` is removed; the policy metadata tests remain.
- The custom app-mentions MCP fixture adds upstream's new `Mcp.Interface.resources`
  (#50680).
- `opencode pair` now prints single-use `/auth/connect/<code>` links (#50970). The
  server still accepts the password, but the custom web QR scanner does not decode
  these links until the pairing UI is ported.
- Regenerating the Client from source produces no changes.

Shared implementation overlap against the fixed upstream baseline, measured with
the command below using `dd786c62a`: **55 modified upstream files, 682 added lines,
65 removed lines**.

### Validation

- Frozen dependency installation and root `bun run check` pass.
- Core 5,560 passed, 21 skipped; Server 69 (three skipped); CLI 328 (nine
  skipped); custom plugin 57.
- Core's 12 failures are environment-only: the known `preload.test.ts` home
  isolation check, and 11 new upstream GitLab OAuth tests (#50422) that need
  local port 8080, which OrbStack occupies on this machine.

## V2 integration — 2026-09-23

### Baselines

- Custom parent: `bea19bc71`.
- Integrated upstream: `8ce629be225b551416d3009e87f02031824c5747` (`upstream/v2`,
  source of the published 2.0.15 release; tag `v2.0.15` only adds the version bump).
  `upstream/beta` stopped at `e5ecb5719` (2.0.6), already integrated below; the
  official `latest` channel is now built from `refs/heads/v2`.
- Local integration branch: `merge-upstream`.
- Runtime: Bun 1.4.2.

The upstream-owned `packages/app`, `packages/ui`, and `packages/session-ui` trees
match the integrated upstream revision exactly.

### Integration points

- Keep custom `session.archived` and replay-only `session.permissions.updated`
  alongside upstream's new `session.metadata.updated` event (schema, projector,
  message updater, event manifest test).
- Promise plugin adapter: adopt upstream's `runtime` context name for the custom
  `mcp.callTool` unload signal.
- Plugin test fixture: keep the custom shared node list and offline layer, adding
  upstream's `ManagedPolicy.node`.
- `packages/schema/src/integration.ts` returns to upstream: upstream's hygiene test
  now permits `Schema.Any` there, making the custom `Schema.Unknown` substitution
  redundant. The custom opaque-metadata test still passes.
- `packages/codemode/test/openapi.test.ts` takes upstream's isolated fixture spec,
  replacing the custom assertion against the live server spec.
- App-custom fixtures add upstream's required `Project.Time.active`; the image test
  follows upstream's declared-errors-as-`Error` client change (#50788).
- Regenerate the Client from source.

Shared implementation overlap against the fixed upstream baseline, measured with
the command below using `8ce629be2`: **53 modified upstream files, 656 added lines,
57 removed lines**.

### Validation

- Frozen dependency installation, root `bun run check` and custom web production
  build pass.
- Core 5,508 passed, 21 skipped; Schema 68; Client 175; CodeMode 1,318;
  Server 67 (three skipped); SDK 32; CLI 323 (nine skipped); TUI 1,362 (two
  skipped); custom plugin 44; App-custom unit 1,116 (one skipped) and browser 219;
  UI-custom 109; Session-UI-custom 208.
- Plugin 9 passed with a symlink-free `TMPDIR`; with the default macOS `TMPDIR`,
  one `host.test.ts` expectation differs only by the `/var` → `/private/var`
  symlink.

## Beta integration — 2026-09-17

### Baselines

- Custom parent: `804155bd7`.
- Integrated upstream: `e5ecb5719de37759e06c57ff05ffc668e98f6f30` (`upstream/beta`, 2.0.6).
- Local integration branch: `merge-beta`.
- Runtime: Bun 1.4.2.

The upstream-owned `packages/app`, `packages/ui`, and `packages/session-ui` trees
match the integrated upstream revision exactly. Custom web API adaptations are
in `packages/app-custom`; its product behavior and independent UI remain intact.

### Integration points

- Adapt custom consumers to project-scoped worktree APIs, session update/form
  APIs, `resume` interruption, inbox delivery updates and `time.created`.
- Bind the custom worktree RPC to its plugin Location's project. Explicit first
  inventory demand runs native discovery before reading the saved inventory.
- Preserve `session.archived` and replay support for historical
  `session.permissions.updated`, alongside upstream `session.permissions`.
- Retain the optional skill `slash` contract and frontmatter parsing consumed
  by the custom composer. Adopt upstream's skill `path` field.
- Use upstream's per-asset lazy decompression while retaining the custom build's
  `app-custom` asset source.
- Probe `/api/info` in custom release tooling, with `/api/health` fallback for
  activation/rollback involving older installed releases.
- Regenerate Protocol OpenAPI and Client from source; adapt fixtures to the
  current API and asynchronous plugin/MCP startup.

Existing shared implementation overlap against the fixed upstream baseline,
including the inherited custom changes: **53 modified upstream files,
585 added lines, 60 removed lines**. This excludes added custom modules, tests,
package manifests and the generated OpenAPI document. Reproduce with:

```sh
git diff --numstat --diff-filter=M e5ecb5719de37759e06c57ff05ffc668e98f6f30 -- \
  packages/core/src packages/cli/src packages/cli/script packages/server/src \
  packages/protocol/src packages/schema/src packages/plugin/src \
  packages/client/src packages/tui/src
```

### Validation and baseline failures

- Frozen dependency installation and root `bun run check` pass.
- Custom web production build passes.
- Custom web unit suite: 1,048 passed, one skipped.
- Core: 5,454 passed, 21 skipped; Server: 65 passed, three skipped;
  CodeMode: 1,269 passed; custom plugin: 41 passed.
- Custom cold-checkout and sidebar worktree HTTP/client integration tests pass.
- Custom plugin source/bundle session-read, app mentions, server RPC integration,
  and release activation/rollback regression tests pass.
- TUI, Schema, upstream App, Desktop, Util, UI-custom and Session-UI-custom
  package suites were exercised successfully.

The initial merge test run had the following failures, reproduced in separate
clean checkouts rather than assumed to be pre-existing. They were subsequently
addressed in the follow-up below.

| Baseline | Package | Failing tests |
| --- | --- | --- |
| Upstream `e5ecb5719` | Client | 4: Effect view timestamp fixture, import-boundary expectation, file API inventory expectation, interrupt wire-contract expectation |
| Upstream `e5ecb5719` | SDK | 2: transport tests expecting the old session-not-found error tag |
| Upstream `e5ecb5719` | CLI | 12: managed-service subprocess tests and debug-paths expectation in this environment |
| Custom `804155bd7` | App-custom browser | 4 top-level suites: sidebar selection, new-session workspace, model selection, sidebar pins |

The browser suites include nested fixture failures (missing Preferences/Server
contexts and a quick-action expectation); the table counts top-level tests.
The two additional browser failures introduced by worktree API changes were
fixed and rerun successfully.

Test logs are retained under the session's temporary directory with the
`merge-beta-` prefix, including `merge-beta-upstream-{client,sdk,cli}.log` and
`merge-beta-custom-base-browser.log` for baseline evidence.

### Follow-up: remaining test failures

- CLI subprocess fixtures now use the isolated environment helper and the
  intended service-config directory. The inherited `OPENCODE_CONFIG_DIR` had
  redirected tests to installed configuration; the debug-paths fixture also
  clears inherited configuration/database overrides.
- Client fixtures use decoded `DateTime.Utc` inputs, the current file/VCS/shell
  API inventory and the `resume` interrupt query. The Effect service entrypoint
  is explicitly checked to remain independent of Protocol.
- SDK transport tests distinguish the HTTP client's `SessionNotFoundError`
  from the embedded service's `Session.NotFoundError`, exercising both paths.
- Browser fixtures provide the current preference, server, worktree, activity
  and RPC contexts. Assertions cover accessible icon controls, expanded search,
  pinned rows sharing Recent without consuming pagination slots, avatar-hidden
  title/time columns and mobile swipe actions. Activity is reset between the
  clock test's LTR/RTL cases.

No production implementation or public API was changed by this follow-up.

Full affected-suite results after the fixes: **Client 168/168, SDK 32/32,
CLI 295/295 and App-custom browser 204/204 passing**. The latter includes the
nested sidebar, workspace and model-selection fixtures. Root lint/typechecking
and `git diff --check` also pass. Follow-up logs use the `fix-remaining-` prefix
in the same temporary directory.

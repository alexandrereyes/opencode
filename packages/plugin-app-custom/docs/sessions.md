# Session tools

`sessions/` registers the Code Mode namespace `sessions`: fourteen tools that read and control Alexandre's sessions as the
app lists and their controls do. Any agent may call them as `tools.sessions.<name>` inside `execute`; the Mestra
(`docs/master-session.md`) is their main user and its instructions name each one by its exact path and input keys.
They were the Mestra's own `tools.mestra.*` controls and the separate `tools.opencode.session_read` until 2026-10-30
(`docs/custom-master-session.md`, "Session tools outside the Mestra").

| Path                       | Former name             | Input / result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.sessions.list`      | `sessions_list`         | Optional `state`, `unread`, `failed`, `query` (title/project words, accent-insensitive), `project` (name or ID), absolute `directory` (and below), `sinceHours`, `archived`, `limit` ≤ 50. Rows carry project, state, unread/failed/outcome, family pending counts, `subagentsRunning`, `backgroundRunning`, `progress` (`done`, `total`, `current` of a running session's Progresso, [progress.md](progress.md)), pinned/notify ("Avisar ao terminar"), relative time and cost (USD, descendants included); `counts` cover every match.                                                                                                                                                                |
| `tools.sessions.projects`  | `projects_list`         | Optional `query`, `limit`. Name, main directory, other worktree directories, session/needs-you/running/unread counts, relative last activity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tools.sessions.status`    | `session_status`        | `sessionID`; the list row plus total cost, tokens, branch, unfinished step/tool, last reply text (tail, 1,500 characters), last run error, files changed by edit/write/patch tools in the last 100 messages, running subagents, `backgroundShells` (each waited-on shell's `sessionID` and `command` when available, up to 200 characters) and the Progresso with every item (`progress.items`).                                                                                                                                                                                                                                                                                                        |
| `tools.sessions.read`      | `opencode.session_read` | `sessionID`, optional `limit` ≤ 50 (20 default) and `cursor`. A compact transcript page, newest first, message text capped at 20,000 characters; `next` reads older messages. Failed and interrupted runs render as `[run failed: <message>]`. Any session is readable, the caller's own and Mestra sessions included.                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools.sessions.search`    | `sessions_search`       | `query` (all words, accent-insensitive), optional `project`, `sinceHours`, `archived`, `limit` ≤ 20. Matches title/project and the latest 200 user/assistant messages of up to 150 recent sessions, with snippets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tools.sessions.send`      | `session_send`          | `sessionID`, text ≤ 12,000 characters, optional `delivery` (`steer` default / `queue`). Returns durable admission ID, not completion.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools.sessions.create`    | `session_create`        | `text`, optional absolute `directory` (omitted: a new managed chat, allocated/claimed/confirmed like the apps), `worktree` (`branch`, `name`, `from`), agent/model/title. Model and agent are validated against the target Location (a `provider/model` ID from `tools.opencode.models` is accepted). A worktree is created with the native strategy from the session's project, named `<repository>-<branch>` by default, then `git switch -c <branch>`; the session moves there before its first message. Any failure removes the empty session (and the worktree when the branch fails), so nothing is half-created. Agent `mestra` is refused: only `custom.master/ensure` creates Mestra sessions. |
| `tools.sessions.update`    | `session_update`        | `sessionID` plus any of `title`, `model`, `agent`, `pinned`, `notify`. Pins and "Avisar ao terminar" use the shared `sidebar.pin`/`sidebar.notify` intents (a new pin goes first in `pinnedSessions`, the Fixadas order, which the apps reorder by dragging with `sidebar.pin.move`: the session lands right before `before` or after `after`, every other pin keeping its place; rev. 2026-11-07); turning either off removes every server key of that session. Muting is gone (see `session-notifications.md`).                                                                                                                                                                                       |
| `tools.sessions.interrupt` | `session_interrupt`     | `sessionID`; interrupts without resuming.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `tools.sessions.mark_read` | `session_mark_read`     | `sessionIDs` or `all: true` (every unread or failed session). Native `session.view` at the session's `time.idle`, the same call the apps make when a session is opened. Already-read or uncontrollable sessions are reported as `skipped`.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tools.sessions.archive`   | `session_archive`       | `sessionIDs`; the app's recursive archive (`archive/index.ts`: interrupt, wait, children, archive). Per-session failures are `skipped`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tools.sessions.requests`  | `requests_list`         | Optional `sessionID`, `limit` ≤ 50. Questions and permissions of roots and their subagents (`subagent` names the owner), compact form fields; 20,000 serialized-character budget, explicit truncation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tools.sessions.answer`    | `request_answer`        | Discriminated `question` (`requestID`, field-key/value `answer`) or `permission` (`requestID`, `allow`), plus the request's own `sessionID`. Native form validation; permissions are once/reject, never persistent approval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tools.sessions.wait`      | `session_wait`          | `sessionID`, optional `timeoutSeconds` (30 default, 120 maximum). Waits until neither the root nor a descendant executes and no waited-on shell remains. Two consecutive idle reads 500 ms apart confirm completion across shell and subagent wakeups. One caller-clock timeout covers the whole wait without interrupting the family; returns `timedOut` and the full `status`.                                                                                                                                                                                                                                                                                                                        |

Former names were `tools.mestra.<name>` (before that `tools.opencode.<name>`) except `read`, which was
`tools.opencode.session_read`. Their tool IDs, and so their permission actions, are now `sessions_<name>`
(`sessions_list`, `sessions_read`, …); no configuration, test or plugin rule named the former IDs
(`mestra_*`, `opencode_session_read`). `sessionTool(name)` maps a call name in any of these forms (Code Mode path,
tool ID, former name) to the current short name, and never a bare native name such as `read` or `search`; the Watch
narration (`watch/delegation.ts`) and the apps' voice narration (`VoiceMasterProgress` in `OpenCodeKit/Voice.swift`) use
the same mapping, so transcripts and servers from before the rename still narrate.

## Catalog

All tools use Standard Schema inputs and outputs. Only `read` is `pinned`, listed in every session's catalog: it is the
session tool other agents use routinely (the apps' session mentions name `tools.sessions.read`), and as
`opencode.session_read` it fitted the budget of every measured catalog. The others compete for the 2,000-token inline budget, so another agent's
catalog shows the namespace and the few listings that fit, and `search` finds the rest. Measurements:
`docs/custom-master-session.md`.

## Other servers

`list`, `search`, `read`, `status`, `send` and `wait` also take `server` and then run on that server
([session-peers.md](session-peers.md)).

## Targets and callers

Controls target only nonarchived top-level sessions, excluding the caller and Mestra sessions; the only exception is a
pending request owned by a subagent, accepted when its top-level ancestor is a valid target. The caller is the calling
session's top-level ancestor: a subagent acts for its whole family, so it cannot interrupt, archive, wait on or message
its own root, nor answer a request of its own family. No deletion is exposed: archive is the destructive limit.

`send` and `create` tag the admitted user prompt with its origin: `{"custom.master":{"sessionID":"<origin>"}}` when the
Mestra sends it (the apps label it "Sessão mestra"), `{"custom.sender":{"sessionID":"<origin>","agent":"<agent>"}}` for
any other agent (the apps show a plain user message).

Every executor receives an explicit `SessionsContext` (session, job, request, message, permission, VCS, worktree, model,
agent, preferences, managed chats and a small `git switch -c` runner), which the tests replace with fixtures.

## Inventory and attention

`sessions/inventory.ts` builds one snapshot per call from every top-level session (archived included, Mestra sessions
excluded), `session.active`, `job.background`, `request.pending`, the shared pins and notify settings from `custom.preferences`, and the managed
chats root. Executing sessions and owners of background shells or requests are walked up their `parentID` chain, so a
root's state and pending counts include its whole family, exactly like the app lists:

- **unread**: the navigation rule (`navigation/index.ts`): `time.idle > time.viewed` and either a newer completion or a
  `succeeded`/`failed` outcome. **failed**: `outcome === "failed"` and not viewed since.
- **state**: `needs-you` when the family has a pending question or permission, else `running` when the root or a
  descendant executes or the family still waits on a background shell, else `idle`. `backgroundRunning` counts those
  shells and is omitted when zero. The rule is navigation's `detachesAt`: a shell counts while its owner is top-level
  or executing, or for 90 minutes after the later of its owner's last idle transition and its start. Unknown or archived
  owners do not count. A root can therefore be `running` with `outcome: "succeeded"` from its last execution.
- **project**: grouped by `projectID`; the name is the basename of the main checkout (the directory with a `.git`
  directory), else the directory with most sessions. Managed chats collapse into one **Conversas** entry.
- Times are also rendered as pt-BR relative strings (`lastActivityAgo`) so answers never do epoch arithmetic.

The Live Activity (`live-activity/`) reads the shared pins and mutes through the same `marksFrom`.

## Tests

`test/sessions.test.ts` covers boundaries, root/self/archive/subagent filters with their reasons, calls from another
agent's session and from a subagent (lists without the caller, origin metadata, refusals for the caller's own family),
the namespace and the pinned `read`, the name mapping, family-aware state and counts, unread/failed rules, list filters,
projects, status (reply, error, files, subagents, cost), search, subagent requests and answers, model/agent validation,
standalone chats, worktrees with branch and their cleanup on failure, update (rename, model, agent, pins/mutes across
server keys), mark read, archive, bounded output, family shells and virtual-clock waits through wakeups and timeout. Core's
`test/tool-opencode-session-read.test.ts` loads the plugin from source and as the minified release bundle, reads durable
cross-project pages through `tools.sessions.read` and checks that unloading the plugin removes it. `test/watch.test.ts`
checks the narration under current and former names.

### Delegation through Antigravity

In an ordinary project session, ACP advertises `subagent` and `sessions_create` as direct MCP tools. The Antigravity context hook distinguishes them when both are available: delegated work uses the native `subagent` lifecycle even for another worktree; a request for an independent conversation uses `sessions_create`. The worktree path belongs in the child's task, not in a new root session. This is guidance to the model, not a change to permissions, session creation or the parent of an existing session.

The CLI's cached MCP schemas and the tool declarations in a generation are not necessarily the same. In a production catalog with 70 tools, the cache included `subagent` with its full agent roster (6,265-byte schema), but the recorded generation included `sessions_create` and not the `subagent` declaration. The plugin now forwards the original per-request description and roster as system instructions and gives the MCP tool a short description. The name, input schema, executable and permissions are unchanged. A resumed diagnostic conversation using that catalog with Gemini 4 Neon called `subagent` with `fablemedium`; the call was intercepted before execution.

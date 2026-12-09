import type { Plugin } from "@opencode/plugin/effect"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"

const provider = { providerID: "antigravity" }

export function describeDelegation(event: Pick<SessionHooks["context" | "compaction"], "system" | "tools">) {
  const subagent = event.tools.subagent
  if (!subagent) return
  // agy can omit the largest MCP declarations. The per-request roster belongs in context, not in its tool budget.
  event.system.push({ type: "text", text: subagent.description })
  subagent.description = "Delegate to an available OpenCode subagent. Starts or continues a child of this session."
  if (!event.tools.sessions_create) return
  event.system.push({
    type: "text",
    text: [
      "When the user requests delegation, use subagent with the requested agent. It starts a child of this session, reports completion here, and accepts follow-ups by its sessionID.",
      "A separate worktree is a checkout, not a separate top-level conversation. For delegated work in a worktree, give the child its absolute checkout path in the subagent prompt. Have the child switch its own session to that directory before working there. Reuse an existing checkout; only create a worktree when authorized.",
      "Use sessions_create only when the user wants a new independent top-level session. Never substitute it for subagent, including if delegation fails.",
    ].join("\n"),
  })
}

export const registerAntigravity = Effect.fn("Antigravity.register")(function* (ctx: Pick<Plugin.Context, "session">) {
  // The ACP worker advertises client tools through MCP, with their original names and schemas.
  yield* ctx.session.hook(
    "experimental.tool.mode",
    (event) =>
      Effect.sync(() => {
        event.direct = true
      }),
    provider,
  )
  yield* ctx.session.hook("context", (event) => Effect.sync(() => describeDelegation(event)), provider)
  // A summary request repeats the conversation's request so the worker answers it from the conversation the CLI
  // already holds, in its cache. With the roster back in the tool declaration, the worker saw other instructions
  // and tools, ended the running turn and read the whole context again.
  yield* ctx.session.hook("compaction", (event) => Effect.sync(() => describeDelegation(event)), provider)
})

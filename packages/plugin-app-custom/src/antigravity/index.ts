import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

const provider = { providerID: "antigravity" }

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
  yield* ctx.session.hook(
    "context",
    (event) =>
      Effect.sync(() => {
        // In Code Mode session management is a separate namespace. ACP presents both as peer tools.
        if (!event.tools.subagent || !event.tools.sessions_create) return
        event.system.push({
          type: "text",
          text: [
            "When the user requests delegation, use subagent with the requested agent. It starts a child of this session, reports completion here, and accepts follow-ups by its sessionID.",
            "A separate worktree is a checkout, not a separate top-level conversation. For delegated work in a worktree, give the child its absolute checkout path in the subagent prompt. Have the child switch its own session to that directory before working there. Reuse an existing checkout; only create a worktree when authorized.",
            "Use sessions_create only when the user wants a new independent top-level session. Never substitute it for subagent, including if delegation fails.",
          ].join("\n"),
        })
      }),
    provider,
  )
})

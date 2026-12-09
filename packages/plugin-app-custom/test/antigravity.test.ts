import { expect, test } from "bun:test"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { describeDelegation, registerAntigravity } from "../src/antigravity"

test("the CLI receives the authorized agent roster as instructions rather than an oversized MCP declaration", () => {
  const roster = Array.from({ length: 75 }, (_, n) => `- reviewer${n}: reviewer for feature ${n}`).join("\n")
  const description = `Spawn a child.\n\nAvailable subagents:\n${roster}`
  const event: Pick<SessionHooks["context"], "system" | "tools"> = {
    system: [],
    tools: { subagent: { description, input: { type: "object" } } },
  }
  describeDelegation(event)
  expect(event.tools.subagent!.description).not.toContain(roster)
  expect(event.system.map((p) => p.text).join("\n")).toContain(description)
})

test("a summary request describes delegation exactly like the request it summarizes", async () => {
  type Shaped = Pick<SessionHooks["context"], "system" | "tools">
  const hooks = new Map<string, (event: Shaped) => Effect.Effect<void>>()
  const session = {
    hook: (name: string, handler: (event: Shaped) => Effect.Effect<void>) =>
      Effect.sync(() => void hooks.set(name, handler)),
  }
  await Effect.runPromise(Effect.scoped(registerAntigravity({ session } as never)))
  const request = (): Shaped => ({
    system: [],
    tools: {
      subagent: {
        description: "Spawn a child.\n\nAvailable subagents:\n- reviewer: reviews",
        input: { type: "object" },
      },
      sessions_create: { description: "Create a session.", input: { type: "object" } },
    },
  })
  const primary = request()
  const summary = request()
  await Effect.runPromise(hooks.get("context")!(primary))
  await Effect.runPromise(hooks.get("compaction")!(summary))
  expect(primary.system.length).toBe(2)
  expect(summary).toEqual(primary)
})

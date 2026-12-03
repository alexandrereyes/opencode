import { expect, test } from "bun:test"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { describeDelegation } from "../src/antigravity"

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

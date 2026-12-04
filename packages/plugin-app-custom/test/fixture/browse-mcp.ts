/**
 * A stand-in for browse's MCP server (`browse mcp`, the plain tools OpenCode gets) for
 * `script/e2e-browser-handoff.ts` and `test/browser-handoff-wait.test.ts`: no relay, no browser. `navigate` answers at
 * once with tab 1. `handoff` only has to exist: the plugin runs that tool itself (`src/browser-handoff/wait.ts`), so a
 * call that reaches this server is a failure, and says so. With `BROWSE_FAKE_CALLS_LOG`, every call that reaches the
 * server is appended there as one JSON line.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { appendFileSync } from "node:fs"

const calls = process.env.BROWSE_FAKE_CALLS_LOG ?? ""
const server = new Server(
  { name: "browse", version: "0.0.0-fake" },
  { capabilities: { tools: {} }, instructions: "Fake browse for tests: no browser." },
)

const tab = { type: "integer", description: "The tab to act on." }
server.setRequestHandler(ListToolsRequestSchema, () =>
  Promise.resolve({
    tools: [
      {
        name: "navigate",
        description: "Open a page (fake: no browser). Without `tab` it opens a new tab and returns its id as `tab`.",
        inputSchema: { type: "object", properties: { url: { type: "string" }, tab }, required: [] },
      },
      {
        name: "handoff",
        description:
          "Ask the user to do something in a tab and wait until they click Continue (fake: the plugin runs it).",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" }, tab, timeoutSeconds: { type: "integer" } },
          required: ["message", "tab"],
        },
      },
    ],
  }),
)

const text = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(isError ? { isError } : {}),
})

server.setRequestHandler(CallToolRequestSchema, (request) => {
  const args = (request.params.arguments ?? {}) as { url?: unknown; tab?: unknown }
  if (calls) appendFileSync(calls, JSON.stringify({ name: request.params.name, arguments: args }) + "\n")
  return Promise.resolve(
    request.params.name === "navigate"
      ? text({ url: args.url, navigated: true, tab: args.tab ?? 1 })
      : text("browse-mcp fixture: handoff reached the MCP server; the plugin should have run it", true),
  )
})

await server.connect(new StdioServerTransport())

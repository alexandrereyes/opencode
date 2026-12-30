import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// Tests run from an agent inherit the managed server's environment. With it, every server a test starts would join
// production's unified summary as one more server and leave its test sessions on the "Todos" Live Activity
// (docs/unified-summary.md, Configuration). Tests that need these variables pass their own env explicitly.
// With its peers, a test's session tools could message production's sessions (docs/session-peers.md).
// With the proxy's address, every server a test starts would also ask the real proxy for its video connector
// (docs/video.md, When the tool is offered).
for (const name of [
  "OPENCODE_HUB",
  "OPENCODE_SUMMARY_HUB",
  "OPENCODE_SUMMARY_HUB_PASSWORD",
  "OPENCODE_SESSION_PEERS",
  "OPENCODE_LLM_PROXY_URL",
  "OPENCODE_RESOURCES_RIG",
])
  delete process.env[name]
// Nor may they take the port production's resources are served on.
process.env.OPENCODE_RESOURCES_HUB_PORT = "0"

// A server that a test starts on a database file imports the legacy auth.json of the data directory, and the global
// directories are read when the modules load. With the developer's own, each such server would carry real
// credentials and reach for the network with them. They are redirected here, before any test file is imported.
// HOME stays: the browser tests use the machine's own Chrome and Playwright sessions.
const root = mkdtempSync(path.join(os.tmpdir(), "opencode-plugin-app-custom-test-"))
for (const name of ["DATA", "CONFIG", "STATE", "CACHE"])
  process.env[`XDG_${name}_HOME`] = path.join(root, name.toLowerCase())
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

// Tests run from an agent inherit the managed server's environment. With it, every server a test starts would join
// production's unified summary as one more server and leave its test sessions on the "Todos" Live Activity
// (docs/unified-summary.md, Configuration). Tests that need these variables pass their own env explicitly.
// With the proxy's address, every server a test starts would also ask the real proxy for its video connector
// (docs/video.md, When the tool is offered).
for (const name of ["OPENCODE_HUB", "OPENCODE_SUMMARY_HUB", "OPENCODE_SUMMARY_HUB_PASSWORD", "OPENCODE_LLM_PROXY_URL"])
  delete process.env[name]

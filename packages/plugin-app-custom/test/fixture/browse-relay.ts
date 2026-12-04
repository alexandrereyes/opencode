/**
 * A stand-in for browse's relay for `script/e2e-browser-handoff.ts`: no browser. It lists tabs 1 and 2 as open and
 * answers every `eval` with `false`, which is what the plugin's handoff card (`src/browser-handoff/card.ts`) reads
 * while nobody clicked Continue; the script continues a handoff through `custom.browser-handoffs/continue`. Captures
 * fail, so a viewer of these tabs shows nothing.
 */
export function fakeRelay() {
  const answer = (value: unknown, isError = false) =>
    Response.json({ content: [{ type: "text", text: JSON.stringify(value) }], ...(isError ? { isError } : {}) })
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const route = new URL(request.url).pathname
      if (route === "/extension/status") return Response.json({ connected: true })
      if (route !== "/tools/call") return Response.json({})
      const call = (await request.json()) as { name?: string }
      if (call.name === "tabs")
        return answer({
          tabs: [1, 2].map((tab) => ({ tab, url: `https://example.com/${tab}`, title: `Fake ${tab}`, lent: false })),
        })
      if (call.name === "eval") return answer(false)
      return answer(`fake relay: no browser for ${String(call.name)}`, true)
    },
  })
}

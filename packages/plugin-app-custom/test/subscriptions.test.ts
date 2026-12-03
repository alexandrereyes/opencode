import { expect, test } from "bun:test"
import { ConfigProvider, Effect } from "effect"
import { consumeReset, googlePlan, read, writeAutomation } from "../src/subscriptions"

const withProxy = <A>(url: string, effect: Effect.Effect<A>) =>
  effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { OPENCODE_LLM_PROXY_URL: url } }))))

test("normalizes quota metadata without returning account secrets and preserves unknown usage", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.startsWith("/_admin/antigravity/")) return new Response(null, { status: 404 })
      if (new URL(request.url).pathname === "/_admin/anthropic/status") return new Response("missing", { status: 404 })
      if (new URL(request.url).pathname === "/_admin/google/status") return new Response("missing", { status: 404 })
      expect(new URL(request.url).pathname).toBe("/_admin/status")
      return Response.json({
        mode: "Enabled",
        resetAutomation: { enabled: false, paused: true, issue: null, authorization: "private" },
        oauth: { accessToken: "oauth-private" },
        accounts: [
          {
            account: {
              id: "one",
              name: "Subscription",
              email: "one@example.test",
              enabled: true,
              token: "private",
              planType: "plus",
              authenticationState: "Authenticated",
            },
            cooldownSeconds: 12,
            usage: {
              fiveHourPercent: 40,
              fiveHourResetAt: "2026-09-10T22:00:00Z",
              weeklyPercent: 125,
              weeklyResetAt: "2026-09-15T02:15:47Z",
              observedAt: "2026-09-09T20:00:00Z",
              hasCapacity: false,
              planType: "pro",
              credential: "usage-private",
            },
            usageAgeSeconds: 4000,
            bankedResets: {
              available: 3,
              earliestExpiresAt: "2026-10-01T12:00:00Z",
              latestExpiresAt: null,
              nonExpiring: 1,
              token: "bank-private",
            },
          },
          {
            account: {
              id: "two",
              name: null,
              email: "two@example.test",
              enabled: false,
              planType: "pro",
              authenticationState: "ReauthenticationRequired",
            },
            cooldownSeconds: 0,
            usage: null,
            usageAgeSeconds: null,
          },
        ],
      })
    },
  })
  const result = await Effect.runPromise(
    withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  expect(result).toEqual({
    status: "ok",
    accounts: [
      {
        id: "one",
        name: "Subscription",
        enabled: true,
        plan: "pro",
        authenticated: true,
        cooldownSeconds: 12,
        bankedResets: {
          available: 3,
          earliestExpiresAt: "2026-10-01T12:00:00Z",
          latestExpiresAt: null,
          nonExpiring: 1,
        },
        fable: null,
        fiveHourRemaining: 60,
        fiveHourResetAt: "2026-09-10T22:00:00Z",
        remaining: 0,
        resetAt: "2026-09-15T02:15:47Z",
        observedAt: "2026-09-09T20:00:00Z",
        stale: true,
        hasCapacity: false,
        credits: null,
      },
      {
        id: "two",
        name: "two@example.test",
        enabled: false,
        plan: "pro",
        authenticated: false,
        cooldownSeconds: 0,
        bankedResets: null,
        fable: null,
        fiveHourRemaining: null,
        fiveHourResetAt: null,
        remaining: null,
        resetAt: null,
        observedAt: null,
        stale: true,
        hasCapacity: null,
        credits: null,
      },
    ],
    automation: { enabled: false },
    anthropic: { status: "disabled", accounts: [], automation: null },
    google: { status: "disabled", accounts: [], automation: null },
  })
  expect(JSON.stringify(result)).not.toContain("private")
})

test("normalizes the Anthropic pool with tiers, both quota windows, active grants and the Fable limit", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.startsWith("/_admin/antigravity/")) return new Response(null, { status: 404 })
      if (new URL(request.url).pathname === "/_admin/status") return Response.json({ accounts: [] })
      if (new URL(request.url).pathname === "/_admin/google/status") return new Response("disabled", { status: 503 })
      expect(new URL(request.url).pathname).toBe("/_admin/anthropic/status")
      return Response.json({
        provider: "anthropic",
        mode: "DryRun",
        resetAutomation: { enabled: true, paused: false },
        accounts: [
          {
            account: {
              id: "claude",
              email: "claude@example.test",
              organizationId: "org-private",
              subscriptionTier: "default_claude_max_5x",
              name: null,
              enabled: true,
              authenticationState: "Authenticated",
            },
            cooldownSeconds: 0,
            usage: {
              observedAt: "2026-09-26T22:41:16Z",
              fiveHourPercent: 1,
              weeklyPercent: 69,
              hasCapacity: true,
              planType: "default_claude_max_20x",
              weeklyResetAt: "2026-09-29T11:59:59Z",
              fiveHourResetAt: "2026-09-27T03:09:59Z",
              fable: {
                percent: 38,
                resetAt: "2026-09-30T14:00:00Z",
                weeklyAllowancePercent: 50,
                weeklyUsedPercent: 12,
              },
            },
            usageAgeSeconds: 60,
            inventory: {
              observedAt: "2026-09-26T22:41:17Z",
              available: [],
              grants: [
                {
                  id: "later",
                  resetsLeft: 2,
                  resetsTotal: 2,
                  endsAt: "2026-11-01T00:00:00Z",
                  paused: false,
                  kind: "weekly",
                },
                {
                  id: "fable",
                  resetsLeft: 1,
                  resetsTotal: 1,
                  endsAt: "2027-03-09T07:59:00Z",
                  paused: false,
                  kind: "fable",
                },
                {
                  id: "fable-used",
                  resetsLeft: 0,
                  resetsTotal: 1,
                  endsAt: "2027-01-01T00:00:00Z",
                  paused: false,
                  kind: "fable",
                },
                { id: "first", resetsLeft: 1, resetsTotal: 1, endsAt: "2026-10-22T16:00:00Z", paused: false },
                { id: "open", resetsLeft: 1, resetsTotal: 1, endsAt: null, paused: false },
                { id: "used", resetsLeft: 0, resetsTotal: 1, endsAt: "2026-10-01T00:00:00Z", paused: false },
                { id: "paused", resetsLeft: 1, resetsTotal: 1, endsAt: "2026-10-02T00:00:00Z", paused: true },
              ],
              eligible: true,
            },
          },
          {
            account: {
              id: "resets-only",
              email: "resets-only@example.test",
              subscriptionTier: "default_claude_max_5x",
              name: null,
              enabled: true,
              authenticationState: "Authenticated",
            },
            cooldownSeconds: 0,
            usage: {
              observedAt: "2026-09-26T22:41:16Z",
              weeklyPercent: 100,
              hasCapacity: false,
              planType: "default_claude_max_5x",
              weeklyResetAt: "2026-09-29T11:59:59Z",
            },
            usageAgeSeconds: 60,
            inventory: {
              grants: [
                {
                  id: "fable",
                  resetsLeft: 1,
                  resetsTotal: 1,
                  endsAt: "2027-03-09T07:59:00Z",
                  paused: false,
                  kind: "fable",
                },
              ],
            },
          },
          {
            account: {
              id: "unknown",
              email: "unknown@example.test",
              subscriptionTier: null,
              name: "Unknown",
              enabled: true,
              authenticationState: "Authenticated",
            },
            cooldownSeconds: 0,
            usage: null,
            usageAgeSeconds: null,
            inventory: null,
          },
        ],
      })
    },
  })
  const result = await Effect.runPromise(
    withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  expect(result).toEqual({
    status: "ok",
    accounts: [],
    automation: null,
    anthropic: {
      status: "ok",
      accounts: [
        {
          id: "claude",
          name: "claude@example.test",
          enabled: true,
          plan: "max20x",
          authenticated: true,
          cooldownSeconds: 0,
          bankedResets: {
            available: 4,
            earliestExpiresAt: "2026-10-22T16:00:00Z",
            latestExpiresAt: "2026-11-01T00:00:00Z",
            nonExpiring: 1,
          },
          fable: {
            remaining: 62,
            resetAt: "2026-09-30T14:00:00Z",
            weeklyShare: 50,
            weeklyGiveBack: 12,
            bankedResets: {
              available: 1,
              earliestExpiresAt: "2027-03-09T07:59:00Z",
              latestExpiresAt: "2027-03-09T07:59:00Z",
              nonExpiring: 0,
            },
          },
          fiveHourRemaining: 99,
          fiveHourResetAt: "2026-09-27T03:09:59Z",
          remaining: 31,
          resetAt: "2026-09-29T11:59:59Z",
          observedAt: "2026-09-26T22:41:16Z",
          stale: false,
          hasCapacity: true,
          credits: null,
        },
        {
          id: "resets-only",
          name: "resets-only@example.test",
          enabled: true,
          plan: "max5x",
          authenticated: true,
          cooldownSeconds: 0,
          bankedResets: { available: 0, earliestExpiresAt: null, latestExpiresAt: null, nonExpiring: 0 },
          fable: {
            remaining: null,
            resetAt: null,
            weeklyShare: null,
            weeklyGiveBack: null,
            bankedResets: {
              available: 1,
              earliestExpiresAt: "2027-03-09T07:59:00Z",
              latestExpiresAt: "2027-03-09T07:59:00Z",
              nonExpiring: 0,
            },
          },
          fiveHourRemaining: null,
          fiveHourResetAt: null,
          remaining: 0,
          resetAt: "2026-09-29T11:59:59Z",
          observedAt: "2026-09-26T22:41:16Z",
          stale: false,
          hasCapacity: false,
          credits: null,
        },
        {
          id: "unknown",
          name: "Unknown",
          enabled: true,
          plan: null,
          authenticated: true,
          cooldownSeconds: 0,
          bankedResets: null,
          fable: null,
          fiveHourRemaining: null,
          fiveHourResetAt: null,
          remaining: null,
          resetAt: null,
          observedAt: null,
          stale: true,
          hasCapacity: null,
          credits: null,
        },
      ],
      automation: { enabled: true },
    },
    google: { status: "disabled", accounts: [], automation: null },
  })
  expect(JSON.stringify(result)).not.toContain("private")
})

test("normalizes the Google pool with its tiers, both Gemini windows and the states that keep an account out", async () => {
  const google = (
    id: string,
    authenticationState: string,
    tiers: { subscriptionTier?: unknown; paidTier?: unknown },
    usage: unknown,
    extra: Record<string, unknown> = {},
  ) => ({
    account: {
      id,
      name: id === "pro" ? "Gemini principal" : null,
      email: `${id}@example.test`,
      subject: "subject-private",
      projectId: "project-private",
      enabled: id !== "off",
      revision: 3,
      generation: 1,
      expiresAt: "2026-11-30T03:00:00Z",
      authenticationState,
      currentTier: "free-tier",
      ineligibleReason: null,
      ineligibleTiers: [],
      ...tiers,
      ...extra,
    },
    usage,
    models: ["gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon"],
    routes: ["gemini-4-neon-high"],
    profileCheckedAt: "2026-11-29T22:00:00Z",
    usageAgeSeconds: usage ? 42 : null,
    backoffSeconds: 0,
    cooldownSeconds: id === "cooling" ? 90 : 0,
    cooldownReason: id === "cooling" ? "Quota" : null,
    inFlight: 1,
  })
  const usage = {
    observedAt: "2026-11-29T22:00:00Z",
    planType: "g1-pro-tier",
    fiveHourPercent: 12.5,
    fiveHourResetAt: "2026-11-30T01:00:00Z",
    weeklyPercent: 40,
    weeklyResetAt: "2026-12-04T12:00:00Z",
    hasCapacity: true,
    thirdParty: { fiveHourPercent: 0, fiveHourResetAt: null, weeklyPercent: 0, weeklyResetAt: null },
  }
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      requests.push(path)
      if (path.startsWith("/_admin/antigravity/")) return new Response(null, { status: 404 })
      if (path === "/_admin/status") return Response.json({ accounts: [] })
      if (path === "/_admin/anthropic/status") return new Response("missing", { status: 404 })
      expect(path).toBe("/_admin/google/status")
      return Response.json({
        status: "ok",
        polling: { lastAttemptAt: "2026-11-29T22:00:00Z", lastSuccessAt: "2026-11-29T22:00:00Z", lastFailure: null },
        agyCliVersion: "1.5.8",
        loaded: true,
        writable: true,
        issues: {},
        // The pool never reports automation, but a proxy that did must not turn it on in the app.
        resetAutomation: { enabled: true },
        accounts: [
          google("pro", "Authenticated", { subscriptionTier: "g1-pro-tier", paidTier: "g1-pro-tier" }, usage, {
            refreshToken: "token-private",
          }),
          google(
            "ultra",
            "Authenticated",
            { subscriptionTier: "standard-tier", paidTier: { id: "g1-ultra-tier" } },
            { ...usage, planType: null, fiveHourPercent: 100, weeklyPercent: 60, hasCapacity: false },
          ),
          google("cooling", "Authenticated", { subscriptionTier: "g1-pro-tier" }, { ...usage, fiveHourPercent: null }),
          google("suspended", "Suspended", { paidTier: "g1-pro-tier" }, null),
          google("verify", "VerificationRequired", { paidTier: "g1-pro-tier" }, null),
          google("login", "ReauthenticationRequired", { paidTier: "g1-pro-tier" }, null),
          google("age", "Ineligible", { subscriptionTier: null }, null, {
            ineligibleReason: "RESTRICTED_AGE",
            ineligibleTiers: [
              { tierId: "g1-pro-tier", reasonCode: "RESTRICTED_AGE", reasonMessage: "private message" },
            ],
          }),
          { ...google("age-item", "Ineligible", {}, null), ineligibleReason: "RESTRICTED_AGE" },
          google("off", "Authenticated", {}, null),
        ],
        apiKeys: { configured: false, active: null, issues: [], keys: [] },
      })
    },
  })
  const result = await Effect.runPromise(
    withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  const none = {
    bankedResets: null,
    fable: null,
    fiveHourRemaining: null,
    fiveHourResetAt: null,
    remaining: null,
    resetAt: null,
    observedAt: null,
    stale: true,
    hasCapacity: null,
    credits: null,
    cooldownSeconds: 0,
  }
  expect(requests.toSorted()).toEqual([
    "/_admin/anthropic/status",
    "/_admin/antigravity/status",
    "/_admin/antigravity/usage",
    "/_admin/google/status",
    "/_admin/status",
  ])
  expect(result.anthropic).toEqual({ status: "disabled", accounts: [], automation: null })
  expect(result.google).toEqual({
    status: "ok",
    accounts: [
      {
        id: "pro",
        name: "Gemini principal",
        enabled: true,
        plan: "aipro",
        authenticated: true,
        cooldownSeconds: 0,
        bankedResets: null,
        fable: null,
        fiveHourRemaining: 87.5,
        fiveHourResetAt: "2026-11-30T01:00:00Z",
        remaining: 60,
        resetAt: "2026-12-04T12:00:00Z",
        observedAt: "2026-11-29T22:00:00Z",
        stale: false,
        hasCapacity: true,
        credits: null,
      },
      {
        id: "ultra",
        name: "ultra@example.test",
        enabled: true,
        // An unknown paid tier passes through until a real Ultra login records its id.
        plan: "g1-ultra-tier",
        authenticated: true,
        cooldownSeconds: 0,
        bankedResets: null,
        fable: null,
        fiveHourRemaining: 0,
        fiveHourResetAt: "2026-11-30T01:00:00Z",
        remaining: 40,
        resetAt: "2026-12-04T12:00:00Z",
        observedAt: "2026-11-29T22:00:00Z",
        stale: false,
        hasCapacity: false,
        credits: null,
      },
      {
        id: "cooling",
        name: "cooling@example.test",
        enabled: true,
        plan: "aipro",
        authenticated: true,
        cooldownSeconds: 90,
        bankedResets: null,
        fable: null,
        fiveHourRemaining: null,
        fiveHourResetAt: "2026-11-30T01:00:00Z",
        remaining: 60,
        resetAt: "2026-12-04T12:00:00Z",
        observedAt: "2026-11-29T22:00:00Z",
        stale: false,
        hasCapacity: true,
        credits: null,
      },
      {
        ...none,
        id: "suspended",
        name: "suspended@example.test",
        enabled: true,
        plan: "aipro",
        authenticated: false,
        state: "suspended",
      },
      {
        ...none,
        id: "verify",
        name: "verify@example.test",
        enabled: true,
        plan: "aipro",
        authenticated: false,
        state: "verification",
      },
      { ...none, id: "login", name: "login@example.test", enabled: true, plan: "aipro", authenticated: false },
      {
        ...none,
        id: "age",
        name: "age@example.test",
        enabled: true,
        plan: null,
        authenticated: false,
        state: "ineligible",
        stateReason: "RESTRICTED_AGE",
      },
      {
        ...none,
        id: "age-item",
        name: "age-item@example.test",
        enabled: true,
        plan: null,
        authenticated: false,
        state: "ineligible",
        stateReason: "RESTRICTED_AGE",
      },
      { ...none, id: "off", name: "off@example.test", enabled: false, plan: null, authenticated: true },
    ],
    automation: null,
  })
  // A plain login keeps the original shape: no `state` key at all.
  expect(Object.keys(result.google.accounts[5]!)).not.toContain("state")
  expect(JSON.stringify(result)).not.toContain("private")
})

test("maps Google tier ids to plans distinct from Codex's", () => {
  expect(googlePlan("g1-pro-tier")).toBe("aipro")
  expect(googlePlan("g1-ultra-tier")).toBe("g1-ultra-tier")
  expect(googlePlan("free-tier")).toBe("free-tier")
  expect(googlePlan(null)).toBeNull()
})

test("uses the CLI's remaining quota directly, including zero, without exposing a legacy account or inventing a plan", async () => {
  const observedAt = "2026-12-02T19:29:41Z"
  const resetAt = "2026-12-09T19:29:41Z"
  for (const [status, remaining] of [
    [200, 98.75],
    [200, 0],
    [401, null],
    [502, null],
  ] as const) {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/_admin/status") return Response.json({ accounts: [] })
        if (path === "/_admin/anthropic/status") return new Response(null, { status: 404 })
        // A proxy before the account pool: only the single-profile route exists.
        if (path === "/_admin/antigravity/status") return new Response(null, { status: 404 })
        expect(path).toBe("/_admin/antigravity/usage")
        return Response.json(
          {
            observedAt,
            weekly: { remainingPercent: remaining, resetAt },
            fiveHour: null,
            planName: "Antigravity Starter Quota",
          },
          { status },
        )
      },
    })
    const result = await Effect.runPromise(
      withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
    )
    if (status === 502) expect(result.google).toEqual({ status: "unavailable", accounts: [], automation: null })
    else {
      expect(result.google.status).toBe("ok")
      expect(result.google.accounts).toHaveLength(1)
      expect(result.google.accounts[0]).toMatchObject({
        id: "antigravity-cli",
        planName: status === 200 ? "Antigravity Starter Quota" : null,
        plan: "antigravity-cli",
        remaining,
        resetAt: status === 200 ? resetAt : null,
        fiveHourRemaining: null,
        fiveHourResetAt: null,
        authenticated: status === 200,
        hasCapacity: remaining === null ? null : remaining > 0,
        bankedResets: null,
      })
    }
  }
})

test("lists every account of the Antigravity CLI pool with its tier, quota and the state that keeps it out", async () => {
  const cli = (id: string, authenticationState: string, extra: Record<string, unknown> = {}) => ({
    id,
    email: `${id}@example.test`,
    name: null,
    enabled: true,
    order: 0,
    authenticationState,
    stateReason: null,
    stateSince: null,
    tier: { id: "g1-pro-tier", name: "Google AI Pro" },
    cooldownSeconds: 0,
    cooldownUntil: null,
    usage: null,
    usageAgeSeconds: null,
    hasCapacity: null,
    selected: false,
    profile: "/private/profile",
    ...extra,
  })
  const requests: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      requests.push(path)
      if (path === "/_admin/status") return Response.json({ accounts: [] })
      if (path === "/_admin/anthropic/status") return new Response(null, { status: 404 })
      expect(path).toBe("/_admin/antigravity/status")
      return Response.json({
        selection: "fill-first",
        accounts: [
          cli("active", "Authenticated", {
            name: "Principal",
            cooldownSeconds: 30,
            usage: {
              observedAt: "2026-12-03T09:44:47.968Z",
              weekly: { remainingPercent: 99, resetAt: "2026-12-10T09:44:47.000Z" },
              fiveHour: { remainingPercent: 42.5, resetAt: "2026-12-03T14:44:47.000Z" },
            },
            usageAgeSeconds: 12,
            hasCapacity: true,
            selected: true,
          }),
          cli("empty", "Authenticated", {
            enabled: false,
            tier: null,
            usage: {
              observedAt: "2026-12-03T09:00:00.000Z",
              weekly: { remainingPercent: 0, resetAt: null },
              fiveHour: null,
            },
            // Quota observed more than 65 minutes ago is shown, but marked stale.
            usageAgeSeconds: 3901,
            hasCapacity: false,
          }),
          cli("suspended", "Suspended", { stateReason: "TOS_VIOLATION", stateSince: "2026-12-03T10:00:00.000Z" }),
          cli("verify", "VerificationRequired", { stateReason: "VALIDATION_REQUIRED" }),
          cli("age", "Ineligible", { stateReason: "RESTRICTED_AGE" }),
          cli("login", "ReauthenticationRequired"),
          // A worker that leaves out everything it does not know.
          { id: "bare", email: "bare@example.test", enabled: true, authenticationState: "Authenticated" },
        ],
      })
    },
  })
  const result = await Effect.runPromise(
    withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  const out = {
    enabled: true,
    plan: "antigravity-cli",
    planName: "Google AI Pro",
    authenticated: false,
    cooldownSeconds: 0,
    bankedResets: null,
    fable: null,
    credits: null,
    remaining: null,
    resetAt: null,
    fiveHourRemaining: null,
    fiveHourResetAt: null,
    observedAt: null,
    stale: true,
    hasCapacity: null,
  }
  // Neither the single-profile route nor the legacy pool is read, so no login shows up twice.
  expect(requests.toSorted()).toEqual(["/_admin/anthropic/status", "/_admin/antigravity/status", "/_admin/status"])
  expect(result.google).toEqual({
    status: "ok",
    automation: null,
    accounts: [
      {
        ...out,
        id: "active",
        name: "Principal",
        authenticated: true,
        cooldownSeconds: 30,
        remaining: 99,
        resetAt: "2026-12-10T09:44:47.000Z",
        fiveHourRemaining: 42.5,
        fiveHourResetAt: "2026-12-03T14:44:47.000Z",
        observedAt: "2026-12-03T09:44:47.968Z",
        stale: false,
        hasCapacity: true,
      },
      {
        ...out,
        id: "empty",
        name: "empty@example.test",
        enabled: false,
        planName: null,
        authenticated: true,
        remaining: 0,
        observedAt: "2026-12-03T09:00:00.000Z",
        stale: true,
        hasCapacity: false,
      },
      { ...out, id: "suspended", name: "suspended@example.test", state: "suspended" },
      { ...out, id: "verify", name: "verify@example.test", state: "verification" },
      { ...out, id: "age", name: "age@example.test", state: "ineligible", stateReason: "RESTRICTED_AGE" },
      { ...out, id: "login", name: "login@example.test" },
      { ...out, id: "bare", name: "bare@example.test", planName: null, authenticated: true },
    ],
  })
  // A lost login keeps the original shape, and only `ineligible` carries the provider's reason.
  expect(Object.keys(result.google.accounts[5]!)).not.toContain("state")
  expect(Object.keys(result.google.accounts[2]!)).not.toContain("stateReason")
  expect(JSON.stringify(result)).not.toContain("private")
})

test("reports the Antigravity CLI pool as unavailable when the worker fails or answers out of contract", async () => {
  for (const response of [
    () => new Response(null, { status: 502 }),
    () => Response.json({ accounts: [{ id: "one" }] }),
  ]) {
    const requests: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/_admin/status") return Response.json({ accounts: [] })
        if (path === "/_admin/anthropic/status") return new Response(null, { status: 404 })
        requests.push(path)
        if (path === "/_admin/antigravity/status") return response()
        // The older routes would answer for another login; they must not stand in for a failing pool.
        return new Response(null, { status: 404 })
      },
    })
    const result = await Effect.runPromise(
      withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
    )
    expect(result.google).toEqual({ status: "unavailable", accounts: [], automation: null })
    expect(requests).toEqual(["/_admin/antigravity/status"])
  }
})

test("returns explicit states for missing configuration and failed or malformed responses", async () => {
  expect(await Effect.runPromise(withProxy("", read()))).toEqual({
    status: "unconfigured",
    accounts: [],
    automation: null,
    anthropic: { status: "disabled", accounts: [], automation: null },
    google: { status: "disabled", accounts: [], automation: null },
  })
  const failed = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 500 }) })
  expect(
    await Effect.runPromise(
      withProxy(failed.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => failed.stop(true)))),
    ),
  ).toEqual({
    status: "unavailable",
    accounts: [],
    automation: null,
    anthropic: { status: "unavailable", accounts: [], automation: null },
    google: { status: "unavailable", accounts: [], automation: null },
  })
  const disabled = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 503 }) })
  expect(
    await Effect.runPromise(
      withProxy(disabled.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => disabled.stop(true)))),
    ),
  ).toEqual({
    status: "unavailable",
    accounts: [],
    automation: null,
    anthropic: { status: "disabled", accounts: [], automation: null },
    google: { status: "disabled", accounts: [], automation: null },
  })
  const malformed = Bun.serve({ port: 0, fetch: () => Response.json({ unexpected: true }) })
  expect(
    await Effect.runPromise(
      withProxy(malformed.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => malformed.stop(true)))),
    ),
  ).toEqual({
    status: "unavailable",
    accounts: [],
    automation: null,
    anthropic: { status: "unavailable", accounts: [], automation: null },
    google: { status: "unavailable", accounts: [], automation: null },
  })
})

test("writes the automation switch to the provider-specific proxy route", async () => {
  const requests: { path: string; method: string; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      requests.push({ path, method: request.method, body: await request.json() })
      if (path === "/_admin/anthropic/banked-resets") return new Response("conflict", { status: 409 })
      return Response.json({ enabled: true, paused: false, mode: "Enabled", loaded: true, blocked: false, issue: null })
    },
  })
  const [codex, anthropic] = await Effect.runPromise(
    withProxy(
      server.url.toString(),
      Effect.all([
        writeAutomation({ provider: "codex", enabled: true }),
        writeAutomation({ provider: "anthropic", enabled: false }),
      ]),
    ).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  expect(codex).toEqual({ enabled: true })
  expect(anthropic).toBeNull()
  expect(requests).toEqual([
    { path: "/_admin/banked-resets", method: "PUT", body: { enabled: true } },
    { path: "/_admin/anthropic/banked-resets", method: "PUT", body: { enabled: false } },
  ])
  expect(await Effect.runPromise(withProxy("", writeAutomation({ provider: "codex", enabled: false })))).toBeNull()
})

test("consumes a banked reset of the requested kind through the provider-specific proxy route and maps failures", async () => {
  const requests: { path: string; method: string }[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      const path = url.pathname + url.search
      requests.push({ path, method: request.method })
      if (path === "/_admin/anthropic/accounts/fable/banked-resets/consume?kind=fable")
        return Response.json({ code: "reset", windowsReset: 1, httpStatus: 200, succeeded: true })
      if (path === "/_admin/accounts/one/banked-resets/consume")
        return Response.json({ code: "reset", windowsReset: 2, httpStatus: 200, succeeded: true, token: "private" })
      if (path === "/_admin/anthropic/accounts/one/banked-resets/consume")
        return Response.json({ code: "rejected", windowsReset: 0, httpStatus: 400, succeeded: false })
      if (path === "/_admin/accounts/empty/banked-resets/consume")
        return Response.json({ error: "no_credit" }, { status: 409 })
      if (path === "/_admin/anthropic/accounts/busy/banked-resets/consume")
        return Response.json({ error: "busy" }, { status: 409 })
      if (path === "/_admin/accounts/token/banked-resets/consume")
        return Response.json({ error: "token_unavailable" }, { status: 409 })
      if (path === "/_admin/accounts/upstream/banked-resets/consume")
        return Response.json({ error: "upstream" }, { status: 502 })
      return new Response("missing", { status: 404 })
    },
  })
  const results = await Effect.runPromise(
    withProxy(
      server.url.toString(),
      Effect.all([
        consumeReset({ provider: "codex", accountId: "one" }),
        consumeReset({ provider: "anthropic", accountId: "one" }),
        consumeReset({ provider: "codex", accountId: "empty" }),
        consumeReset({ provider: "anthropic", accountId: "busy" }),
        consumeReset({ provider: "codex", accountId: "token" }),
        consumeReset({ provider: "codex", accountId: "upstream" }),
        consumeReset({ provider: "codex", accountId: "unknown" }),
        consumeReset({ provider: "anthropic", accountId: "fable", kind: "fable" }),
        consumeReset({ provider: "anthropic", accountId: "one", kind: "weekly" }),
        consumeReset({ provider: "codex", accountId: "one", kind: "fable" }),
      ]),
    ).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  expect(results).toEqual([
    { status: "ok", result: { code: "reset", windowsReset: 2 } },
    { status: "consume_failed" },
    { status: "no_credit" },
    { status: "busy" },
    { status: "consume_failed" },
    { status: "consume_failed" },
    { status: "consume_failed" },
    { status: "ok", result: { code: "reset", windowsReset: 1 } },
    { status: "consume_failed" },
    // Codex has no Fable resets: nothing is sent.
    { status: "no_credit" },
  ])
  expect(requests).toEqual([
    { path: "/_admin/accounts/one/banked-resets/consume", method: "POST" },
    { path: "/_admin/anthropic/accounts/one/banked-resets/consume", method: "POST" },
    { path: "/_admin/accounts/empty/banked-resets/consume", method: "POST" },
    { path: "/_admin/anthropic/accounts/busy/banked-resets/consume", method: "POST" },
    { path: "/_admin/accounts/token/banked-resets/consume", method: "POST" },
    { path: "/_admin/accounts/upstream/banked-resets/consume", method: "POST" },
    { path: "/_admin/accounts/unknown/banked-resets/consume", method: "POST" },
    { path: "/_admin/anthropic/accounts/fable/banked-resets/consume?kind=fable", method: "POST" },
    { path: "/_admin/anthropic/accounts/one/banked-resets/consume", method: "POST" },
  ])
  expect(await Effect.runPromise(withProxy("", consumeReset({ provider: "codex", accountId: "one" })))).toEqual({
    status: "consume_failed",
  })
})

test("times out an unresponsive proxy after eight seconds", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) })
  const started = performance.now()
  const result = await Effect.runPromise(
    withProxy(server.url.toString(), read()).pipe(Effect.ensuring(Effect.sync(() => server.stop(true)))),
  )
  expect(result).toEqual({
    status: "unavailable",
    accounts: [],
    automation: null,
    anthropic: { status: "unavailable", accounts: [], automation: null },
    google: { status: "unavailable", accounts: [], automation: null },
  })
  expect(performance.now() - started).toBeGreaterThanOrEqual(7_500)
}, 10_000)

test("cancels the upstream request when the RPC work is interrupted", async () => {
  const requested = Promise.withResolvers<Request>()
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requested.resolve(request)
      return new Promise<Response>(() => {})
    },
  })
  const controller = new AbortController()
  const pending = Effect.runPromise(withProxy(server.url.toString(), read()), { signal: controller.signal })
  const request = await requested.promise
  const aborted = Promise.withResolvers<void>()
  request.signal.addEventListener("abort", () => aborted.resolve(), { once: true })
  controller.abort()
  await expect(pending).rejects.toThrow()
  await aborted.promise
  server.stop(true)
})

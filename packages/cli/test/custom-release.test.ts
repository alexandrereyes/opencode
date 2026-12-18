import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { chmod, mkdir, mkdtemp, readlink, realpath, rename, rm, stat } from "node:fs/promises"
import { ServerAuth } from "@opencode/server/auth"
import { Option } from "effect"
import { migrate } from "../script/custom-migrate"
import os from "node:os"
import path from "node:path"
import { serverConfig } from "../script/custom-config"
import { verifyActionFlags } from "../script/custom-parser-smoke"
import {
  activate,
  artifacts,
  digest,
  backup,
  command,
  health,
  installMacProxy,
  installProxy,
  launchd,
  label,
  proxyLabel,
  resourcesHubPort,
  manifest,
  plist,
  point,
  pointer,
  privateEnvScript,
  prune,
  publish,
  seal,
  scripts,
  serviceCredential,
  settings,
  systemd,
  unit,
  unitName,
  verifyWebUi,
  webUi,
} from "../script/custom-release"

const first = "a".repeat(40)
const second = "b".repeat(40)
const homes: string[] = []

function launchHost(home: string) {
  const state = {
    time: 0,
    registered: true,
    alive: true,
    bootouts: 0,
    bootstraps: 0,
    owner: home,
    queryError: false,
    transient: 0,
    permanent: false,
    stuck: false,
  }
  const host = {
    async run(args: string[]) {
      if (args[0] === "print") {
        if (state.queryError) return { code: 1, stdout: "", stderr: "Permission denied" }
        return state.registered
          ? { code: 0, stdout: `program = ${state.owner}/bin/serve\npid = 12345\n`, stderr: "" }
          : { code: 113, stdout: "", stderr: `Could not find service "${label}" in domain for user gui` }
      }
      if (args[0] === "bootout") {
        state.bootouts++
        return { code: 0, stdout: "", stderr: "" }
      }
      state.bootstraps++
      if (state.permanent) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" }
      if (state.bootstraps <= state.transient) return { code: 37, stdout: "", stderr: "Operation already in progress" }
      state.registered = true
      return { code: 0, stdout: "", stderr: "" }
    },
    async alive() {
      return state.alive
    },
    now: () => state.time,
    async sleep(ms: number) {
      state.time += ms
      if (state.stuck || !state.bootouts) return
      if (state.time >= 500) state.registered = false
      if (state.time >= 1000) state.alive = false
    },
  }
  return { state, host }
}

test("launchd waits for both removal and process exit even with a free port", async () => {
  const home = await fixture()
  const fixtureHost = launchHost(home)
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = socket.port
  socket.stop(true)
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port }))
  const service = launchd(home, fixtureHost.host)
  const server = { value: undefined as ReturnType<typeof Bun.serve> | undefined }
  const run = fixtureHost.host.run
  fixtureHost.host.run = async (args) => {
    if (args[0] === "bootstrap") {
      expect(fixtureHost.state.time).toBe(1000)
      expect(fixtureHost.state.alive).toBe(false)
      expect(await pointer(home, "current")).toBe(second)
      server.value = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: () => Response.json({ version: `0.0.0-custom.${second}`, pid: 12345 }),
      })
    }
    return run(args)
  }
  try {
    await activate(home, second, { skipBackup: true }, service)
  } finally {
    await server.value?.stop(true)
  }
  expect(fixtureHost.state.bootstraps).toBe(1)
})

test("launchd retries explicit in-progress responses but reconciles a registered job", async () => {
  const fixtureHost = launchHost("/fixture")
  fixtureHost.state.registered = false
  fixtureHost.state.transient = 1
  const service = launchd("/fixture", fixtureHost.host)
  await service.start()
  expect(fixtureHost.state.bootstraps).toBe(2)
  await service.start()
  expect(fixtureHost.state.bootstraps).toBe(2)
  expect(await service.pid()).toBe(12345)
})

test.each(["permanent", "transient"])("launchd bounds %s bootstrap failure", async (kind) => {
  const fixtureHost = launchHost("/fixture")
  fixtureHost.state.registered = false
  fixtureHost.state.permanent = kind === "permanent"
  fixtureHost.state.transient = 10
  await expect(launchd("/fixture", fixtureHost.host).start()).rejects.toThrow("bootstrap failed")
  expect(fixtureHost.state.bootstraps).toBe(kind === "permanent" ? 1 : 3)
})

test("bootstrap error with an owned registration reconciles without another bootstrap", async () => {
  const fixtureHost = launchHost("/fixture")
  fixtureHost.state.registered = false
  const run = fixtureHost.host.run
  fixtureHost.host.run = async (args) => {
    const result = await run(args)
    if (args[0] === "bootstrap") return { code: 5, stdout: "", stderr: "Input/output error" }
    return result
  }
  await launchd("/fixture", fixtureHost.host).start()
  expect(fixtureHost.state.bootstraps).toBe(1)
})

test("ownership change during teardown aborts without unloading the new owner", async () => {
  const fixtureHost = launchHost("/fixture")
  const run = fixtureHost.host.run
  fixtureHost.host.run = async (args) => {
    const result = await run(args)
    if (args[0] === "bootout") fixtureHost.state.owner = "/other"
    return result
  }
  await expect(launchd("/fixture", fixtureHost.host).stop()).rejects.toThrow("another runtime")
  expect(fixtureHost.state.bootouts).toBe(1)
  expect(fixtureHost.state.bootstraps).toBe(0)
})

test("launchd teardown timeout and unknown ownership prevent pointer switch", async () => {
  const home = await fixture()
  const fixtureHost = launchHost(home)
  fixtureHost.state.stuck = true
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port: socket.port }))
  socket.stop(true)
  await expect(activate(home, second, { skipBackup: true }, launchd(home, fixtureHost.host))).rejects.toThrow(
    "timed out",
  )
  expect(fixtureHost.state.time).toBe(65_000)
  expect(await pointer(home, "current")).toBe(first)
  fixtureHost.state.owner = "/other"
  await expect(launchd(home, fixtureHost.host).stop()).rejects.toThrow("another runtime")
  await expect(launchd(home, fixtureHost.host).start()).rejects.toThrow("another runtime")
  expect(fixtureHost.state.bootouts).toBe(1)
  expect(fixtureHost.state.bootstraps).toBe(0)
  fixtureHost.state.queryError = true
  await expect(launchd(home, fixtureHost.host).stop()).rejects.toThrow("Permission denied")
})

test("shared server config leaves MCP servers to the user config", () => {
  expect(serverConfig("/release/plugin")).toEqual({
    update: "disable",
    plugins: ["/release/plugin"],
  })
})

afterEach(async () => {
  await Promise.all(
    homes.splice(0).map(async (home) => {
      await command(["chmod", "-R", "u+w", home])
      await rm(home, { recursive: true, force: true })
    }),
  )
})

async function fixture() {
  await mkdir(path.join(os.tmpdir(), "opencode"), { recursive: true })
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode", "manual-' &-")))
  homes.push(home)
  for (const commit of [first, second]) {
    const directory = path.join(home, "releases", commit)
    for (const file of artifacts) await Bun.write(`${directory}/${file}`, "fixture")
    await Bun.write(
      `${directory}/manual-release.json`,
      JSON.stringify({
        format: 2,
        hashes: Object.fromEntries(
          await Promise.all(artifacts.map(async (file) => [file, await digest(`${directory}/${file}`)])),
        ),
        commit,
        version: `0.0.0-custom.${commit}`,
        platform: process.platform,
        arch: process.arch,
      }),
    )
  }
  await Bun.write(`${home}/password`, "fixture-secret\n")
  await mkdir(`${home}/data/opencode`, { recursive: true })
  const db = new Database(`${home}/data/opencode/custom.db`)
  db.exec("CREATE TABLE facts (value TEXT); INSERT INTO facts VALUES ('preserved')")
  // The restart-recovery markers that activation reconciles when it switches from plain `serve`.
  db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_suspended INTEGER)")
  db.close()
  await point(home, "current", first)
  await point(home, "prepared", second)
  return home
}

test("atomic release pointers and manifest reject non-release targets", async () => {
  const home = await fixture()
  await point(home, "current", second)
  expect(await pointer(home, "current")).toBe(second)
  expect((await manifest(home, second)).version).toBe(`0.0.0-custom.${second}`)
  await expect(point(home, "current", "../../elsewhere")).rejects.toThrow("full commit SHA")
  await Bun.write(`${home}/releases/${second}/manual-release.json`, "{}")
  await expect(manifest(home, second)).rejects.toThrow("Invalid or incompatible")
})

test("hash verification rejects an edited artifact before any lifecycle operation", async () => {
  const home = await fixture()
  await Bun.write(`${home}/releases/${second}/plugin/index.js`, "tampered")
  await expect(manifest(home, second)).rejects.toThrow("integrity check failed")
  await expect(activate(home, second, { dryRun: true })).rejects.toThrow("integrity check failed")
})

test("publication renames writable staging before making the entire release read-only", async () => {
  const home = await fixture()
  await mkdir(`${home}/builds`)
  const staging = `${home}/builds/release`
  await rename(`${home}/releases/${second}`, staging)
  await seal(staging, second)
  expect((await stat(staging)).mode & 0o200).toBe(0o200)
  await publish(home, second, staging)
  const release = await manifest(home, second)
  for (const name of ["", "bin", "plugin", "manual-release.json", ...artifacts])
    expect((await stat(path.join(release.directory, name))).mode & 0o222).toBe(0)
  expect(await pointer(home, "prepared")).toBe(second)
  expect(await Bun.file(`${staging}/manual-release.json`).exists()).toBe(false)
})

test("publication recovers writable releases without resealing modified artifacts", async () => {
  const home = await fixture()
  await point(home, "prepared", first)
  const directory = `${home}/releases/${second}`
  const original = await Bun.file(`${directory}/manual-release.json`).text()
  expect((await stat(directory)).mode & 0o200).toBe(0o200)
  await Bun.write(`${directory}/plugin/index.js`, "tampered")
  await expect(publish(home, second)).rejects.toThrow("integrity check failed")
  expect(await pointer(home, "prepared")).toBe(first)
  expect(await Bun.file(`${directory}/manual-release.json`).text()).toBe(original)
  expect((await stat(directory)).mode & 0o200).toBe(0o200)
  await Bun.write(`${directory}/plugin/index.js`, "fixture")
  await publish(home, second)
  await publish(home, second)
  expect((await stat(directory)).mode & 0o222).toBe(0)
  expect((await manifest(home, second)).commit).toBe(second)
  expect(await Bun.file(`${directory}/manual-release.json`).text()).toBe(original)
  expect(await pointer(home, "prepared")).toBe(second)
})

test("manual pruning protects pointers and dry-run leaves all artifacts intact", async () => {
  const home = await fixture()
  const commit = "c".repeat(40)
  const directory = `${home}/releases/${commit}`
  for (const file of artifacts) await Bun.write(`${directory}/${file}`, "fixture")
  await Bun.write(
    `${directory}/manual-release.json`,
    JSON.stringify({
      format: 2,
      commit,
      version: `0.0.0-custom.${commit}`,
      platform: process.platform,
      arch: process.arch,
      hashes: Object.fromEntries(
        await Promise.all(artifacts.map(async (file) => [file, await digest(`${directory}/${file}`)])),
      ),
    }),
  )
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port: socket.port }))
  socket.stop(true)
  await prune(home, 0, true)
  expect(await Bun.file(`${directory}/manual-release.json`).exists()).toBe(true)
  await prune(home, 0, false)
  expect(await Bun.file(`${directory}/manual-release.json`).exists()).toBe(false)
  expect((await manifest(home, first)).commit).toBe(first)
  expect((await manifest(home, second)).commit).toBe(second)
})

test("migration dry-run, preservation and retries use only validated fixture lifecycle", async () => {
  const home = await fixture()
  const user = `${home}/user`
  const calls: string[] = []
  const state = { beta: true }
  await rm(`${home}/password`)
  await Bun.write(
    `${home}/environment.sh`,
    `export OPENCODE_DB='${home.replaceAll("'", "'\\''")}/data/opencode/custom.db'\nexport OPENCODE_CONFIG_DIR='${home.replaceAll("'", "'\\''")}/existing-config'\n`,
  )
  await Bun.write(
    `${home}/config/opencode/service-custom.json`,
    JSON.stringify({ port: 4178, password: "fixture-secret" }),
  )
  await Bun.write(`${user}/Library/LaunchAgents/local.opencode.custom-service.plist`, "known fixture")
  await Bun.write(`${user}/.opencode/bin/opencode2`, "old binary")
  const host = {
    async validateOld(file: string, launcher: string) {
      expect(await Bun.file(file).text()).toBe("known fixture")
      expect(launcher).toBe(`${home}/bin/serve.sh`)
    },
    async stopOld() {
      calls.push("old-stop")
    },
    async beta() {
      return state.beta ? 1234 : undefined
    },
    async stopBeta(pid: number) {
      expect(pid).toBe(1234)
      calls.push("beta-stop")
      state.beta = false
    },
    async activate(commit: string) {
      calls.push("activate")
      await point(home, "current", commit)
    },
  }
  await migrate(home, user, { dryRun: true }, host)
  expect(calls).toEqual([])
  expect(await Bun.file(`${home}/password`).exists()).toBe(false)
  await expect(migrate(home, user, { replaceLauncher: true }, host)).rejects.toThrow("--stop-beta")
  await expect(
    migrate(
      home,
      user,
      { replaceLauncher: true, stopBeta: true },
      {
        ...host,
        async stopBeta() {
          throw new Error("fixture beta shutdown failed")
        },
      },
    ),
  ).rejects.toThrow("fixture beta shutdown failed")
  expect(calls).toEqual([])
  expect(await Bun.file(`${user}/Library/LaunchAgents/local.opencode.custom-service.plist`).text()).toBe(
    "known fixture",
  )
  expect(await pointer(home, "current")).toBe(first)
  await migrate(home, user, { replaceLauncher: true, stopBeta: true }, host)
  await migrate(home, user, { replaceLauncher: true, stopBeta: true }, host)
  expect(calls).toEqual(["beta-stop", "old-stop", "activate", "activate"])
  expect(await Bun.file(`${home}/password`).text()).toBe("fixture-secret")
  expect((await stat(`${home}/password`)).mode & 0o777).toBe(0o600)
  expect((await stat(`${home}/manual.json`)).mode & 0o777).toBe(0o600)
  expect(await readlink(`${user}/.opencode/bin/opencode2`)).toBe(`${home}/bin/opencode2`)
  expect(Array.from(new Bun.Glob("opencode2.pre-custom-*").scanSync(`${user}/.opencode/bin`))).toHaveLength(1)
  const unknown = {
    ...host,
    async validateOld() {
      throw new Error("unknown label")
    },
  }
  await Bun.write(`${user}/Library/LaunchAgents/local.opencode.custom-service.plist`, "unknown")
  await expect(migrate(home, user, { dryRun: true }, unknown)).rejects.toThrow("unknown label")
})

test("SQLite backup includes committed WAL content and leaves source intact", async () => {
  const home = await fixture()
  const config = await settings(home)
  const db = new Database(config.database)
  try {
    db.exec("PRAGMA journal_mode=WAL; INSERT INTO facts VALUES ('in WAL')")
    await backup(config.database, `${home}/backup.sqlite`)
    const saved = new Database(`${home}/backup.sqlite`, { readonly: true })
    try {
      expect(saved.query("SELECT value FROM facts ORDER BY rowid").all()).toEqual([
        { value: "preserved" },
        { value: "in WAL" },
      ])
      expect(db.query("SELECT count(*) AS count FROM facts").get()).toEqual({ count: 2 })
    } finally {
      saved.close()
    }
  } finally {
    db.close()
  }
})

test("activation dry-run and rollback refusal never invoke lifecycle or change current", async () => {
  const home = await fixture()
  const service = {
    async pid() {
      throw new Error("must not query PID")
    },
    async start() {
      throw new Error("must not start")
    },
    async stop() {
      throw new Error("must not stop")
    },
  }
  await activate(home, second, { dryRun: true }, service)
  await expect(activate(home, second, { rollback: true }, service)).rejects.toThrow("--database-compatible")
  expect(await pointer(home, "current")).toBe(first)
  expect(await Bun.file(`${home}/bin/serve`).exists()).toBe(false)
})

test.each([false, true])(
  "authenticated activation (skipBackup=%s) and rollback retain data and password",
  async (skipBackup) => {
    const home = await fixture()
    const state = { version: `0.0.0-custom.${first}`, authorization: "", starts: 0, stops: 0, hubs: [] as string[] }
    const serve = (port: number) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch(request) {
          state.authorization = request.headers.get("authorization") ?? ""
          if (state.authorization !== `Basic ${Buffer.from("opencode:fixture-secret").toString("base64")}`)
            return new Response(null, { status: 401 })
          const endpoint = state.version === `0.0.0-custom.${first}` ? "/api/health" : "/api/info"
          if (new URL(request.url).pathname !== endpoint) return new Response(null, { status: 404 })
          return Response.json({ healthy: true, version: state.version, pid: process.pid })
        },
      })
    const stateServer = { value: serve(0) }
    const port = stateServer.value.port!
    await Bun.write(`${home}/manual.json`, JSON.stringify({ port }))
    const service = {
      async pid() {
        return process.pid
      },
      async stop() {
        state.stops++
        await stateServer.value.stop(true)
      },
      async start() {
        state.starts++
        state.version = `0.0.0-custom.${await pointer(home, "current")}`
        stateServer.value = serve(port)
      },
      // A Mac that cannot take the hub is reported after the server is healthy, never undoing the activation.
      async hub(release: { commit: string; directory: string }) {
        state.hubs.push(`${release.commit}:${path.basename(release.directory)}`)
        throw new Error("mac unreachable")
      },
    }
    const database = (await settings(home)).database
    const markers = () => {
      const db = new Database(database, { readonly: true })
      const result = {
        jobs: db.query("SELECT key FROM kv WHERE key LIKE 'job.background/%' ORDER BY key").all(),
        suspended: db.query("SELECT id FROM session_v2 WHERE time_suspended IS NOT NULL ORDER BY id").all(),
        other: db.query("SELECT key FROM kv WHERE key NOT LIKE 'job.background/%'").all(),
      }
      db.close()
      return result
    }
    const mark = (suffix: string) => {
      const db = new Database(database)
      db.run("INSERT INTO kv VALUES (?, '{}')", [`job.background/msg_${suffix}`])
      db.run("INSERT INTO session_v2 VALUES (?, 1)", [`ses_${suffix}`])
      db.close()
    }
    mark("plain")
    const unrelated = new Database(database)
    unrelated.run("INSERT INTO kv VALUES ('custom.preferences', '{}')")
    unrelated.close()
    try {
      await activate(home, second, { skipBackup }, service)
      expect(Array.from(new Bun.Glob("backups/*/database.sqlite").scanSync(home))).toHaveLength(skipBackup ? 0 : 1)
      expect(await Bun.file(`${home}/config/opencode/service-custom.json`).json()).toEqual({
        password: "fixture-secret",
      })
      // The first managed-service start must not resume what plain `serve` left behind; other keys stay.
      expect(markers()).toEqual({ jobs: [], suspended: [], other: [{ key: "custom.preferences" }] })
      mark("service")
      expect(await pointer(home, "current")).toBe(second)
      expect(await pointer(home, "previous")).toBe(first)
      await activate(home, first, { rollback: true, compatible: true }, service)
      // Once the launcher runs service mode, restart continuity owns the markers.
      expect(markers()).toEqual({
        jobs: [{ key: "job.background/msg_service" }],
        suspended: [{ id: "ses_service" }],
        other: [{ key: "custom.preferences" }],
      })
      expect(Array.from(new Bun.Glob("backups/*/database.sqlite").scanSync(home))).toHaveLength(skipBackup ? 1 : 2)
      expect(await pointer(home, "current")).toBe(first)
      expect(state.starts).toBe(2)
      expect(state.stops).toBe(2)
      expect(state.hubs).toEqual([`${second}:${second}`, `${first}:${first}`])
      expect((await health(home, port)).ready).toBe(true)
      expect(await Bun.file(`${home}/password`).text()).toBe("fixture-secret\n")
      const db = new Database((await settings(home)).database, { readonly: true })
      expect(db.query("SELECT value FROM facts").all()).toEqual([{ value: "preserved" }])
      db.close()
    } finally {
      await stateServer.value.stop(true)
    }
  },
)

test.each([false, true])(
  "failed startup (skipBackup=%s) stops attempted release without silently downgrading the database",
  async (skipBackup) => {
    const home = await fixture()
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    await Bun.write(`${home}/manual.json`, JSON.stringify({ port: listener.port }))
    listener.stop(true)
    const calls: string[] = []
    await expect(
      activate(
        home,
        second,
        { skipBackup },
        {
          async pid() {
            throw new Error("must not query PID before a failed startup")
          },
          async stop() {
            calls.push("stop")
          },
          async start() {
            calls.push("start")
            throw new Error("fixture boot failure")
          },
        },
      ),
    ).rejects.toThrow(skipBackup ? "No database backup was created." : "Backup:")
    expect(calls).toEqual(["stop", "start", "stop"])
    expect(await pointer(home, "current")).toBe(second)
    expect(await pointer(home, "previous")).toBe(first)
    expect(Array.from(new Bun.Glob("backups/*/database.sqlite").scanSync(home))).toHaveLength(skipBackup ? 0 : 1)
  },
)

test.each(["waiting-port", "healthcheck"])("reporter failure at %s does not interrupt activation", async (phase) => {
  const home = await fixture()
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = socket.port
  socket.stop(true)
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port }))
  const state = {
    stops: 0,
    starts: 0,
    reports: [] as string[],
    server: undefined as ReturnType<typeof Bun.serve> | undefined,
  }
  try {
    await activate(
      home,
      second,
      {
        skipBackup: true,
        async report(value) {
          state.reports.push(value)
          if (value === phase) {
            expect(state.stops).toBe(1)
            expect(state.starts).toBe(phase === "healthcheck" ? 1 : 0)
            throw new Error("fixture journal IO failure")
          }
        },
      },
      {
        async pid() {
          return process.pid
        },
        async stop() {
          state.stops++
        },
        async start() {
          state.starts++
          state.server = Bun.serve({
            hostname: "127.0.0.1",
            port,
            fetch(request) {
              if (
                request.headers.get("authorization") !==
                `Basic ${Buffer.from("opencode:fixture-secret").toString("base64")}`
              )
                return new Response(null, { status: 401 })
              return Response.json({ version: `0.0.0-custom.${second}`, pid: process.pid })
            },
          })
        },
      },
    )
    expect(state.reports).toContain(phase)
    expect(state.stops).toBe(1)
    expect(state.starts).toBe(1)
    expect(await health(home, port)).toMatchObject({ ready: true, version: `0.0.0-custom.${second}` })
    expect(await pointer(home, "current")).toBe(second)
  } finally {
    await state.server?.stop(true)
  }
})

test("a different managed-service password aborts activation before any lifecycle step", async () => {
  const home = await fixture()
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = socket.port
  socket.stop(true)
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port }))
  const file = `${home}/config/opencode/service-custom.json`
  await Bun.write(file, JSON.stringify({ port, password: "other-secret" }))
  const calls: string[] = []
  await expect(
    activate(
      home,
      second,
      { skipBackup: true },
      {
        async pid() {
          throw new Error("must not query PID")
        },
        async stop() {
          calls.push("stop")
        },
        async start() {
          calls.push("start")
        },
      },
    ),
  ).rejects.toThrow("different password")
  expect(calls).toEqual([])
  expect(await pointer(home, "current")).toBe(first)
  expect(await Bun.file(file).json()).toEqual({ port, password: "other-secret" })
})

test("seeding the managed-service password keeps the other service settings private", async () => {
  const home = await fixture()
  const file = `${home}/config/opencode/service-custom.json`
  await Bun.write(file, JSON.stringify({ hostname: "127.0.0.1", port: 4178 }))
  await serviceCredential(home, await settings(home))
  expect(await Bun.file(file).json()).toEqual({ hostname: "127.0.0.1", port: 4178, password: "fixture-secret" })
  expect((await stat(file)).mode & 0o777).toBe(0o600)
})

test("cleanup failure retains the original startup cause", async () => {
  const home = await fixture()
  const socket = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port: socket.port }))
  socket.stop(true)
  const original = new Error("fixture original bootstrap failure")
  const state = { stops: 0 }
  const error = await activate(
    home,
    second,
    { skipBackup: true },
    {
      async pid() {
        throw new Error("must not query PID before a failed startup")
      },
      async stop() {
        state.stops++
        if (state.stops === 2) throw new Error("fixture cleanup failure")
      },
      async start() {
        throw original
      },
    },
  ).then(
    () => undefined,
    (failure: unknown) => failure,
  )
  expect(error).toBeInstanceOf(Error)
  if (!(error instanceof Error)) throw new Error("Expected activation failure")
  expect(error.cause).toBe(original)
  expect(error.message).toContain("fixture original bootstrap failure")
  expect(error.message).toContain("cleanup failed: Error: fixture cleanup failure")
  expect(state.stops).toBe(2)
  expect(await pointer(home, "current")).toBe(second)
})

test("another service on the configured port is never stopped, including a non-JSON 401", async () => {
  const home = await fixture()
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null, { status: 401 }) })
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port: server.port }))
  const calls: string[] = []
  try {
    expect((await health(home, server.port!)).status).toBe(401)
    await expect(
      activate(
        home,
        second,
        {},
        {
          async pid() {
            throw new Error("must not query another service")
          },
          async stop() {
            calls.push("stop")
          },
          async start() {
            calls.push("start")
          },
        },
      ),
    ).rejects.toThrow("another release/service")
    expect(calls).toEqual([])
    expect(await pointer(home, "current")).toBe(first)
  } finally {
    await server.stop(true)
  }
})

test.each(["different", "missing", "unregistered"])(
  "activation rejects a matching release with a %s process identity",
  async (identity) => {
    const home = await fixture()
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
    const port = listener.port
    listener.stop(true)
    await Bun.write(`${home}/manual.json`, JSON.stringify({ port }))
    const state = { stops: 0, server: undefined as ReturnType<typeof Bun.serve> | undefined }
    try {
      await expect(
        activate(
          home,
          second,
          { skipBackup: true },
          {
            async pid() {
              return identity === "unregistered" ? undefined : process.pid
            },
            async stop() {
              state.stops++
            },
            async start() {
              state.server = Bun.serve({
                hostname: "127.0.0.1",
                port,
                fetch: () =>
                  Response.json({
                    version: `0.0.0-custom.${second}`,
                    pid: identity === "missing" ? undefined : identity === "different" ? process.pid + 1 : process.pid,
                  }),
              })
            },
          },
        ),
      ).rejects.toThrow("Healthcheck PID")
      expect(state.stops).toBe(2)
      expect(await pointer(home, "current")).toBe(second)
      expect(await pointer(home, "previous")).toBe(first)
      // Cleanup belongs to the launchd job; it must not terminate the other listener.
      expect((await health(home, port)).ready).toBe(true)
    } finally {
      await state.server?.stop(true)
    }
  },
)

test("already-active shortcut verifies the launchd PID before claiming success", async () => {
  const home = await fixture()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version: `0.0.0-custom.${first}`, pid: process.pid }),
  })
  await Bun.write(`${home}/manual.json`, JSON.stringify({ port: server.port, environment: { FIXTURE_CHANGED: "new" } }))
  await Bun.write(`${home}/bin/serve`, "previous server launcher")
  await Bun.write(`${home}/bin/opencode2`, "previous client launcher")
  const service = {
    async pid() {
      return process.pid + 1
    },
    async start() {
      throw new Error("must not start")
    },
    async stop() {
      throw new Error("must not stop")
    },
  }
  try {
    const failure = await activate(home, first, { skipBackup: true }, service).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    if (!(failure instanceof Error)) throw new Error("Expected PID verification failure")
    expect(failure.message).toContain("no service, launcher or release pointer was changed")
    expect(failure.message).toContain("Healthcheck PID")
    expect(failure.message).toContain(`lsof -nP -iTCP:${server.port} -sTCP:LISTEN`)
    expect(failure.message).toContain(
      process.platform === "linux"
        ? `systemctl --user status ${label}.service`
        : `launchctl print gui/${process.getuid!()}/${label}`,
    )
    service.pid = async () => process.pid
    await activate(home, first, { skipBackup: true }, service)
    expect(await pointer(home, "current")).toBe(first)
    expect(await Bun.file(`${home}/bin/serve`).text()).toBe("previous server launcher")
    expect(await Bun.file(`${home}/bin/opencode2`).text()).toBe("previous client launcher")
  } finally {
    await server.stop(true)
  }
})

async function launcherFixture(port = 4178, environment: Record<string, string> = {}) {
  const home = await fixture()
  const config = { ...(await settings(home)), port, environment }
  const output = scripts(home, config)
  await Bun.write(`${home}/launcher`, output.tui)
  await Bun.write(
    `${home}/releases/${first}/bin/opencode`,
    '#!/bin/sh\nprintf "%s\\0" "$PWD" "$OPENCODE_DISABLE_AUTOUPDATE" "${OPENCODE_CONFIG_DIR-}" "${OPENCODE_DB-}" "${XDG_CONFIG_HOME-}" "$@"\n',
  )
  await chmod(`${home}/releases/${first}/bin/opencode`, 0o755)
  await command(["/bin/sh", "-n", `${home}/launcher`], home)
  return {
    home,
    config,
    output,
    async run(args: string[]) {
      const child = Bun.spawn(["/bin/sh", `${home}/launcher`, ...args], {
        cwd: home,
        env: {
          ...process.env,
          OPENCODE_CONFIG_DIR: "/caller-config",
          OPENCODE_DB: "/caller.db",
          XDG_CONFIG_HOME: "/caller-xdg",
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { code, stdout, stderr }
    },
  }
}

test("launcher inserts the explicit server at the command boundary and preserves operands", async () => {
  const fixture = await launcherFixture()
  const server = ["--server", "http://127.0.0.1:4178"]
  const cases = [
    { input: [], output: server },
    { input: ["a directory"], output: [...server, "a directory"] },
    { input: ["--", "service"], output: [...server, "--", "service"] },
    { input: ["run", "--", "x"], output: ["run", ...server, "--", "x"] },
    { input: ["run", "--", "--help"], output: ["run", ...server, "--", "--help"] },
    { input: ["run", "--help"], output: ["run", ...server, "--help"] },
    { input: ["run", "service"], output: ["run", ...server, "service"] },
    { input: ["run", "update", "uninstall", "serve"], output: ["run", ...server, "update", "uninstall", "serve"] },
    { input: ["run", "", "line\nline", "a ' quote"], output: ["run", ...server, "", "line\nline", "a ' quote"] },
    { input: ["api", "get", "/api/info"], output: ["api", ...server, "get", "/api/info"] },
    { input: ["--print-logs", "run", "x"], output: ["--print-logs", "run", ...server, "x"] },
    { input: ["--print-logs", "false", "run"], output: ["--print-logs", "false", "run", ...server] },
    { input: ["--log-level", "debug", "run"], output: ["--log-level", "debug", "run", ...server] },
    { input: ["--log-level=info", "run"], output: ["--log-level=info", "run", ...server] },
    { input: ["--prompt", "service"], output: ["--prompt", "service", ...server] },
    { input: ["--session", "id", "--continue"], output: ["--session", "id", "--continue", ...server] },
    { input: ["auth", "--print-logs", "list"], output: ["auth", "--print-logs", "list", ...server] },
    { input: ["session", "export", "id"], output: ["session", "export", ...server, "id"] },
    ...["mini", "models", "stats", "reload"].map((name) => ({ input: [name], output: [name, ...server] })),
    ...["login", "logout", "switch"].map((name) => ({ input: ["auth", name], output: ["auth", name, ...server] })),
    ...["list", "delete", "import"].map((name) => ({ input: ["session", name], output: ["session", name, ...server] })),
  ]
  for (const entry of cases) {
    const result = await fixture.run(entry.input)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout.split("\0")).toEqual([
      fixture.home,
      "1",
      "/caller-config",
      "/caller.db",
      "/caller-xdg",
      ...entry.output,
      "",
    ])
  }
  expect(fixture.output.server).toContain(
    'exec "$release/bin/opencode" serve --service --hostname 127.0.0.1 --port 4178',
  )
  // Service mode ignores OPENCODE_PASSWORD; the credential lives in the managed-service config.
  expect(fixture.output.server).not.toContain("OPENCODE_PASSWORD")
  expect(plist(fixture.home)).toContain("&amp;")
  expect(plist(fixture.home)).toContain("<key>ProcessType</key><string>Interactive</string>")
  expect(plist(fixture.home)).not.toContain("fixture-secret")
})

test("launcher passes audited local commands without a server flag and with runtime paths", async () => {
  const fixture = await launcherFixture()
  for (const args of [
    ["mcp", "add", "fixture", "--global", "--", "cmd", "update"],
    ["--print-logs", "mcp", "add", "fixture", "--", "cmd"],
    ["plugin", "add", "example-plugin"],
    ["plugin", "remove", "example-plugin"],
    ["debug", "paths", "db"],
    ["plugin", "--help"],
    ["mcp", "list", "--help"],
    ["mcp", "auth", "--help"],
    ["mcp", "logout", "-h"],
    ["plugin", "list", "--help"],
    ["plugin", "check", "--help"],
    ["plugin", "update", "-h"],
    ["debug", "agents", "--help"],
    ["debug", "config", "--help"],
    ["pair", "--help"],
    ["-h", "pair"],
  ]) {
    const result = await fixture.run(args)
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout.split("\0")).toEqual([
      fixture.home,
      "1",
      fixture.config.config,
      fixture.config.database,
      `${fixture.home}/config`,
      ...args,
      "",
    ])
  }
})

test("help never bypasses lifecycle routing or admits unreviewed subcommands", async () => {
  const fixture = await launcherFixture()
  for (const command of [
    ["serve"],
    ["upgrade"],
    ["update"],
    ["uninstall"],
    ["acp"],
    ...["start", "stop", "restart", "set", "unset"].map((name) => ["service", name]),
    ["mcp", "unreviewed"],
    ["plugin", "unreviewed"],
    ["debug", "unreviewed"],
  ]) {
    for (const flag of ["--help", "-h"]) {
      for (const args of [
        [flag, ...command],
        [...command, flag],
        [command[0], flag, ...command.slice(1)],
      ]) {
        const result = await fixture.run(args)
        expect(result.code).toBe(2)
        expect(result.stdout).toBe("")
      }
    }
  }
  expect((await fixture.run(["serve", "-h", "0.0.0.0"])).code).toBe(2)
})

test("compiled help inventory distinguishes local aliases from global action flags", () => {
  const help = (local: string) => `DESCRIPTION
  Fixture

USAGE
  opencode fixture

FLAGS
  ${local}

GLOBAL FLAGS
  --help, -h       Show help
  --version, -v    Show version
`
  expect(() => verifyActionFlags(help("--hostname string  Listen address"), "fixture")).not.toThrow()
  expect(() => verifyActionFlags(help("--helpful, --version-label string  Labels"), "fixture")).not.toThrow()
  for (const flag of ["--hostname, -h string", "--help boolean", "--verbose, -v boolean", "--version string"])
    expect(() => verifyActionFlags(help(`${flag}  Local option`), "fixture")).toThrow("local help/version flag")
  expect(() => verifyActionFlags("Unknown help format", "fixture")).toThrow("unrecognized help sections")
})

test("runtime-specific XDG defaults remain isolated while explicit overrides are honored", async () => {
  const fixture = await launcherFixture(4178, { XDG_CONFIG_HOME: "/user config" })
  expect(fixture.output.server).toContain("export XDG_CONFIG_HOME='/user config'")
  const result = await fixture.run(["debug", "paths"])
  expect(result.code).toBe(0)
  expect(result.stdout.split("\0")[4]).toBe("/user config")
})

test("local launcher preserves multiline environment values exactly", async () => {
  const value = "first line\nsecond 'quoted' $HOME\nlast\\part"
  const fixture = await launcherFixture(4178, { FIXTURE_MULTILINE: value })
  await Bun.write(`${fixture.home}/releases/${first}/bin/opencode`, '#!/bin/sh\nprintf "%s" "$FIXTURE_MULTILINE"\n')
  expect(await fixture.run(["debug", "paths"])).toEqual({ code: 0, stdout: value, stderr: "" })
})

test("launcher rejects lifecycle commands and unsafe handlers with actionable alternatives", async () => {
  const fixture = await launcherFixture()
  const cases = [
    ...["serve", "upgrade", "update", "uninstall"].map((name) => ({ input: [name], message: "custom:*" })),
    ...["start", "stop", "restart", "set", "unset"].map((name) => ({ input: ["service", name], message: "custom:*" })),
    { input: ["--print-logs", "serve"], message: "custom:*" },
    { input: ["--print-logs", "false", "serve"], message: "custom:*" },
    { input: ["--log-level", "debug", "service", "--print-logs", "restart"], message: "custom:*" },
    { input: ["--prompt", "a prompt", "serve"], message: "custom:*" },
    { input: ["mcp", "list"], message: 'opencode api mcp.list --param "location[directory]=$PWD"' },
    { input: ["mcp", "auth"], message: "/mcps" },
    { input: ["mcp", "logout"], message: "opencode auth" },
    { input: ["plugin", "list"], message: "opencode api plugin.list" },
    { input: ["plugin", "check"], message: "opencode api plugin.check" },
    {
      input: ["plugin", "update"],
      message: 'opencode api plugin.update --param "location[directory]=$PWD" --data \'{"targets":["<package>"]}\'',
    },
    { input: ["debug", "config"], message: "opencode api config.get" },
    { input: ["debug", "agents"], message: "opencode api agent.list" },
    { input: ["pair"], message: "opencode api server.pair" },
    { input: ["acp"], message: "private server" },
    { input: ["service", "status", "extra"], message: "Unexpected argument" },
    { input: ["service", "get", "password", "extra"], message: "Unexpected argument" },
  ]
  for (const entry of cases) {
    const result = await fixture.run(entry.input)
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(entry.message)
  }
  for (const flag of [
    "--standalone",
    "--standalone=true",
    "--server",
    "--server=http://other",
    "--password=x",
    "--wizard",
    "--no-wizard",
  ]) {
    for (const args of [[flag], ["run", flag], ["run", "--", flag], [flag, "run"], ["mcp", "list", "--help", flag]]) {
      const result = await fixture.run(args)
      expect(result.code).toBe(2)
      expect(result.stdout).toBe("")
    }
  }
})

test("launcher service reads use the runtime credential and never invoke the binary", async () => {
  const fixture = await launcherFixture(41234)
  const version = await fixture.run(["service", "get", "password", "--version"])
  expect(version.code).toBe(0)
  expect(version.stdout).not.toContain("fixture-secret")
  expect(version.stdout.split("\0").slice(5, -1)).toEqual(["service", "get", "password", "--version"])
  // Read adapters work even when a release is unavailable; they cannot elect a server.
  await rm(`${fixture.home}/current`)
  const help = await fixture.run(["service", "get", "password", "--help"])
  expect(help.code).toBe(0)
  expect(help.stdout).toContain("Usage:")
  expect(help.stdout).not.toContain("fixture-secret")
  const configuration = await fixture.run(["service", "get"])
  expect(configuration.code).toBe(0)
  expect(configuration.stderr).toBe("")
  expect(JSON.parse(configuration.stdout)).toEqual({ hostname: "127.0.0.1", port: 41234 })
  expect(await fixture.run(["service", "get", "password"])).toEqual({ code: 0, stdout: "fixture-secret\n", stderr: "" })
  expect(await fixture.run(["--print-logs", "service", "get", "port"])).toEqual({
    code: 0,
    stdout: "41234\n",
    stderr: "",
  })
  expect(await fixture.run(["service", "get", "hostname"])).toEqual({ code: 0, stdout: "127.0.0.1\n", stderr: "" })
  await rm(`${fixture.home}/password`)
  expect((await fixture.run(["service", "get", "password"])).code).not.toBe(0)
  expect(await fixture.run(["service", "status"])).toEqual({ code: 0, stdout: "stopped\n", stderr: "" })
  expect(await Bun.file(`${fixture.home}/password`).exists()).toBe(false)
})

test("launcher service status checks authenticated health, legacy health, and stopped states", async () => {
  const state = { code: 200, legacy: false, requests: [] as string[] }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      state.requests.push(path)
      if (request.headers.get("authorization") !== `Basic ${Buffer.from("opencode:fixture-secret").toString("base64")}`)
        return new Response(null, { status: 401 })
      if (state.legacy && path === "/api/info") return new Response(null, { status: 404 })
      return Response.json({ version: "fixture", pid: process.pid }, { status: state.code })
    },
  })
  const fixture = await launcherFixture(server.port!)
  try {
    expect(await fixture.run(["service", "status"])).toEqual({
      code: 0,
      stdout: `http://127.0.0.1:${server.port}\n`,
      stderr: "",
    })
    state.legacy = true
    expect((await fixture.run(["service", "status"])).stdout).toBe(`http://127.0.0.1:${server.port}\n`)
    expect(state.requests).toEqual(["/api/info", "/api/info", "/api/health"])
    state.legacy = false
    for (const code of [401, 500, 503]) {
      state.code = code
      expect(await fixture.run(["service", "status"])).toEqual({ code: 0, stdout: "stopped\n", stderr: "" })
    }
    state.code = 200
    await Bun.write(`${fixture.home}/password`, "wrong-password")
    expect((await fixture.run(["service", "status"])).stdout).toBe("stopped\n")
  } finally {
    await server.stop(true)
  }
  expect(await fixture.run(["service", "status"])).toEqual({ code: 0, stdout: "stopped\n", stderr: "" })
})

test("the launcher pins the resources hub port the 4096 proxy forwards to", async () => {
  const home = await fixture()
  const output = scripts(home, await settings(home))
  expect(output.server).toContain(`export OPENCODE_RESOURCES_HUB_PORT='${resourcesHubPort}'`)
  const custom = scripts(home, { ...(await settings(home)), environment: { OPENCODE_RESOURCES_HUB_PORT: "4300" } })
  expect(custom.server).toContain("export OPENCODE_RESOURCES_HUB_PORT='4300'")
})

test("only the managed server gets the sealed summary link, even while migrating its plain environment", async () => {
  const home = await fixture()
  await Bun.write(
    `${home}/manual.json`,
    JSON.stringify({
      environment: { OPENCODE_SUMMARY_HUB: "http://old.invalid" },
      privateEnvironment: { OPENCODE_SUMMARY_HUB: "http://managed.invalid" },
    }),
  )
  const output = scripts(home, await settings(home))
  await Bun.write(`${home}/serve`, output.server)
  await Bun.write(`${home}/bin/private-env`, output.privateEnv ?? "", { mode: 0o700 })
  await chmod(`${home}/bin/private-env`, 0o700)
  await Bun.write(`${home}/releases/${first}/server-config.json`, "{}")
  // Exercise the real private-channel reader and plugin settings in both processes. Bun.spawn without env can
  // pass the initial command to the child even after PrivateEnv.load deletes it from process.env.
  const probe = `import { PrivateEnv } from ${JSON.stringify(Bun.resolveSync("@opencode/util/private-env", import.meta.dir))};
import { linkSettings } from ${JSON.stringify(path.resolve(import.meta.dir, "../../plugin-app-custom/src/live-activity/link.ts"))};
const loaded = PrivateEnv.load(); if (loaded.status === "failed") throw Error(loaded.reason); console.log(linkSettings().target ?? "unlinked");`
  const binary = `${home}/releases/${first}/bin/opencode`
  await Bun.write(
    binary,
    `#!${process.execPath}\n${probe}\nconsole.log(Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(probe)}], { stderr: "inherit" }).stdout.toString().trim())`,
  )
  await chmod(binary, 0o755)
  const server = Bun.spawnSync(["/bin/sh", `${home}/serve`], {
    env: { PATH: process.env.PATH, OPENCODE_SUMMARY_HUB: "http://inherited.invalid" },
  })
  expect(server.stderr.toString()).toBe("private-env: not started by the server it was written for; nothing loaded\n")
  expect(server.stdout.toString().trim().split("\n")).toEqual(["http://managed.invalid", "unlinked"])
})

test("manual.json mycred keeps secrets out of the server's environment: bin/private-env prints them for the server", async () => {
  const home = await fixture()
  const variables = {
    WATCH_JSON: "opencode/watch/token.json",
    APNS_P8: "opencode/apns/key.p8",
    AFTER: "opencode/after",
  }
  await Bun.write(
    `${home}/manual.json`,
    JSON.stringify({ mycred: { keychain: "opencode-skills", helper: `${home}/mycred`, variables } }),
  )
  const output = scripts(home, await settings(home))
  expect(output.server).not.toContain("mycred")
  await Bun.write(`${home}/serve`, output.server)
  await Bun.write(`${home}/releases/${first}/server-config.json`, "{}")
  await Bun.write(`${home}/releases/${first}/bin/opencode`, '#!/bin/sh\nprintf "%s" "$OPENCODE_PRIVATE_ENV_COMMAND"\n')
  await chmod(`${home}/releases/${first}/bin/opencode`, 0o755)
  const served = Bun.spawnSync(["/bin/sh", `${home}/serve`])
  expect(JSON.parse(served.stdout.toString())).toEqual([`${home}/bin/private-env`, expect.stringMatching(/^\d+$/)])
  expect(scripts(home, { ...(await settings(home)), mycred: undefined }).privateEnv).toBeUndefined()
  await Bun.write(`${home}/private-env`, output.privateEnv ?? "")
  // Fake helper: `get` prints a multi-line value per path, or exits with $DOWN for the path named in $DOWN_PATH.
  await Bun.write(
    `${home}/mycred`,
    '#!/bin/sh\n[ "$1 $2 $3" = "get --keychain opencode-skills" ] || exit 64\nfor last; do :; done\n[ "$last" = "${DOWN_PATH-}" ] && exit "$DOWN"\nprintf "value of %s\\nsecond line\\n" "$last"\n',
  )
  await chmod(`${home}/mycred`, 0o755)
  const run = async (env: Record<string, string>) => {
    const child = Bun.spawn(["/bin/sh", `${home}/private-env`, String(process.pid)], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, pairs: stdout.split("\0"), stderr }
  }
  const all = await run({})
  expect(all.code).toBe(0)
  expect(all.pairs).toEqual([
    "WATCH_JSON",
    "value of opencode/watch/token.json\nsecond line",
    "APNS_P8",
    "value of opencode/apns/key.p8\nsecond line",
    "AFTER",
    "value of opencode/after\nsecond line",
    "",
  ])
  // A missing credential skips only its variable; an unreachable vault stops the rest, and the server still starts.
  const missing = await run({ DOWN_PATH: "opencode/apns/key.p8", DOWN: "66" })
  expect(missing.pairs.filter((_, index) => index % 2 === 0)).toEqual(["WATCH_JSON", "AFTER", ""])
  expect(missing.stderr).toContain(
    "MyCredentials opencode/apns/key.p8 unavailable (exit 66); the server starts without APNS_P8",
  )
  const down = await run({ DOWN_PATH: "opencode/apns/key.p8", DOWN: "69" })
  expect(down.code).toBe(0)
  expect(down.pairs.filter((_, index) => index % 2 === 0)).toEqual(["WATCH_JSON", ""])
  expect(`${missing.stderr}${down.stderr}`).not.toContain("value of")
})

test("a sandbox's private channel omits the managed hub address and its vault password", async () => {
  const home = await fixture()
  await Bun.write(
    `${home}/manual.json`,
    JSON.stringify({
      privateEnvironment: { OPENCODE_SUMMARY_HUB: "http://managed.invalid", OTHER: "a'b" },
      mycred: { keychain: "fixture", variables: { OPENCODE_SUMMARY_HUB_PASSWORD: "fixture/hub" } },
    }),
  )
  const config = await settings(home)
  await Bun.write(`${home}/private-env`, privateEnvScript(config, "sandbox") ?? "")
  const result = Bun.spawnSync(["/bin/sh", `${home}/private-env`])
  expect(result.stderr.toString()).toBe("") // The production credential wasn't even requested.
  expect(result.stdout.toString()).toBe("OTHER\0a'b\0")
})

// The Mac runtime reads its LaunchAgent with /usr/bin/plutil; on Linux, installMacProxy (below) covers the proxy.
test.skipIf(process.platform !== "darwin")(
  "proxy installation only touches the job that runs this runtime's proxy",
  async () => {
    const home = await fixture()
    const agents = path.join(home, "agents")
    await mkdir(`${home}/bin`, { recursive: true })
    await mkdir(agents)
    expect(await installProxy(home, agents)).toContain("skipped")
    const job = (program: string) =>
      Bun.write(
        `${agents}/${proxyLabel}.plist`,
        `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>${proxyLabel}</string><key>ProgramArguments</key><array><string>/opt/homebrew/bin/node</string><string>${program.replaceAll("&", "&amp;")}</string></array></dict></plist>`,
      )
    await job("/elsewhere/bin/proxy.mjs")
    expect(await installProxy(home, agents)).toContain("skipped")
    await job(`${home}/bin/proxy.mjs`)
    await Bun.write(
      `${home}/bin/proxy.mjs`,
      await Bun.file(path.join(import.meta.dir, "../script/custom-proxy.mjs")).text(),
    )
    expect(await installProxy(home, agents)).toBe("proxy unchanged")
  },
)

/** Runs `custom-proxy.mjs` on a free port against fake server and hub listeners that record what they receive. */
async function proxyFixture(config: Record<string, unknown> = { password: "pw" }) {
  const home = await fixture()
  const seen: {
    target: string
    path: string
    authorization: string | null
    cookie: string | null
    directory: string | null
  }[] = []
  const record = (target: string, request: Request) =>
    seen.push({
      target,
      path: new URL(request.url).pathname + new URL(request.url).search,
      authorization: request.headers.get("authorization"),
      cookie: request.headers.get("cookie"),
      directory: request.headers.get("x-opencode-directory"),
    })
  const echo = {
    message: (socket: { send(value: string): unknown }, message: string | Buffer) =>
      void socket.send(`echo:${message}`),
  }
  const upstream = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      record("server", request)
      if (server.upgrade(request, { data: undefined })) return undefined
      return new Response("server")
    },
    websocket: echo,
  })
  const hub = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      record("hub", request)
      if (server.upgrade(request, { data: undefined })) return undefined
      return new Response("hub")
    },
    websocket: echo,
  })
  await mkdir(`${home}/config/opencode`, { recursive: true })
  await Bun.write(
    `${home}/config/opencode/service-custom.json`,
    JSON.stringify({ hostname: "127.0.0.1", port: upstream.port, ...config }),
  )
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = listener.port
  listener.stop(true)
  const proxy = Bun.spawn([Bun.which("node")!, path.join(import.meta.dir, "../script/custom-proxy.mjs")], {
    env: {
      ...process.env,
      OPENCODE_CUSTOM_HOME: home,
      OPENCODE_PROXY_PORT: String(port),
      OPENCODE_RESOURCES_HUB_PORT: String(hub.port),
    },
    stdout: "ignore",
    stderr: "inherit",
  })
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 10_000
  while (
    Date.now() < deadline &&
    !(await fetch(`${base}/resources/x/snapshot`).then(
      (response) => response.ok,
      () => false,
    ))
  )
    await Bun.sleep(50)
  seen.length = 0
  return {
    home,
    port,
    base,
    seen,
    /** The status line and headers the proxy answers to a WebSocket upgrade. */
    async upgrade(target: string, headers: Record<string, string> = {}) {
      const { promise, resolve } = Promise.withResolvers<string>()
      let text = ""
      const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          data(_socket, data) {
            text += data.toString()
            if (text.includes("\r\n\r\n")) resolve(text)
          },
          close: () => resolve(text),
        },
      })
      socket.write(
        [
          `GET ${target} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          "Connection: Upgrade",
          "Upgrade: websocket",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
          "",
          "",
        ].join("\r\n"),
      )
      const response = await promise
      socket.end()
      return response
    },
    async close() {
      proxy.kill()
      await proxy.exited
      void upstream.stop(true)
      void hub.stop(true)
    },
  }
}

test("a release build names its web UI: a prebuilt bundle or none, never an assumed default", () => {
  expect(webUi({ OPENCODE_WEB_DIR: "/bundles/web" })).toEqual({
    flags: [],
    description: "embedded Rune Web bundle /bundles/web",
  })
  expect(webUi({ OPENCODE_CUSTOM_WEB: "none" }).flags).toEqual(["--skip-web-ui"])
  expect(() => webUi({})).toThrow("Choose the release's web UI")
  expect(() => webUi({ OPENCODE_WEB_DIR: "target/web" })).toThrow("absolute path")
})

test("the smoke accepts the web UI the release chose, and refuses a server that answers for the other choice", async () => {
  const pages = (files: Record<string, string>) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.headers.get("authorization") !== "Basic fixture") return new Response(null, { status: 401 })
        const name = new URL(request.url).pathname.slice(1) || "index.html"
        const body = files[name]
        return body === undefined
          ? new Response(null, { status: 404 })
          : new Response(body, {
              headers: { "content-type": name.endsWith(".html") ? "text/html" : "text/javascript" },
            })
      },
    })
  const bundle = { "index.html": "<!doctype html>", "boot.js": "", "app.js": "", "app_bg.wasm": "" }
  const { "app_bg.wasm": _, ...incomplete } = bundle
  const headers = { authorization: "Basic fixture" }
  const servers = { embedded: pages(bundle), none: pages({}), incomplete: pages(incomplete) }
  const origin = (name: keyof typeof servers) => servers[name].url.href.replace(/\/$/, "")
  try {
    expect(await verifyWebUi(origin("embedded"), headers, true)).toBe("embedded")
    expect(await verifyWebUi(origin("none"), headers, false)).toBe("none")
    await expect(verifyWebUi(origin("none"), headers, true)).rejects.toThrow("did not serve its page (HTTP 404)")
    await expect(verifyWebUi(origin("embedded"), headers, false)).rejects.toThrow("answered 200")
    await expect(verifyWebUi(origin("incomplete"), headers, true)).rejects.toThrow("did not serve app_bg.wasm")
  } finally {
    await Promise.all(Object.values(servers).map((server) => server.stop(true)))
  }
})

const basic = (secret: string, user = "opencode") => `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}`
/** A session token issued by the server itself (pairing links); `old` stamps it in the past. */
function sessionToken(password: string, old = false) {
  const now = old ? Date.now() - (ServerAuth.SESSION_COOKIE_SECONDS + 60) * 1000 : Date.now()
  return ServerAuth.issueSession(ServerAuth.Config.of({ password: Option.some(password), username: "opencode" }), now)!
}
async function echoed(url: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket(url, { headers } as unknown as string[])
  return new Promise<string>((resolve, reject) => {
    socket.onopen = () => socket.send("ping")
    socket.onmessage = (event) => {
      resolve(String(event.data))
      socket.close()
    }
    socket.onerror = () => reject(new Error("websocket failed"))
  })
}

test("the 4096 proxy refuses requests without the server's credentials and never adds them", async () => {
  if (!Bun.which("node")) return
  const proxy = await proxyFixture()
  try {
    const status = async (target: string, headers: Record<string, string> = {}) =>
      (await fetch(proxy.base + target, { headers })).status
    const missing = await fetch(`${proxy.base}/api/session`)
    expect(missing.status).toBe(401)
    expect(missing.headers.get("www-authenticate")).toBe('Basic realm="Secure Area"')
    expect(await missing.json()).toEqual({ _tag: "UnauthorizedError", message: "Authentication required" })
    // Like the server: browser fetches get no challenge, so no native prompt stalls the web app.
    const fetched = await fetch(`${proxy.base}/api/session`, { headers: { "sec-fetch-mode": "cors" } })
    expect([fetched.status, fetched.headers.get("www-authenticate")]).toEqual([401, null])
    expect(await status("/api/session", { authorization: basic("wrong") })).toBe(401)
    expect(await status("/api/session", { authorization: basic("pw", "admin") })).toBe(401)
    expect(await status("/api/session", { authorization: basic(sessionToken("other")) })).toBe(401)
    expect(await status(`/api/session?auth_token=${Buffer.from("opencode:wrong").toString("base64")}`)).toBe(401)
    // A wrong auth_token wins over a right header, as on the server.
    expect(
      await status(`/api/session?auth_token=${Buffer.from("opencode:wrong").toString("base64")}`, {
        authorization: basic("pw"),
      }),
    ).toBe(401)
    expect(await status("/api/pty/p1/connect")).toBe(401)
    // Dot segments are resolved before the checks: no detour through /resources or a ticketed route.
    expect(await status("/resources/../api/session")).toBe(401)
    expect(await status("/resources/%2e%2e/api/session")).toBe(401)
    expect(await status("/api/pty/p1/connect/../../../session?ticket=t")).toBe(401)
    // The server no longer signs anyone in by cookie, so a valid session token in one is not a credential.
    expect(await status("/api/session", { cookie: `a=b; opencode_session_${proxy.port}=${sessionToken("pw")}` })).toBe(
      401,
    )
    expect(proxy.seen).toEqual([])

    expect(await (await fetch(`${proxy.base}/api/session`, { headers: { authorization: basic("pw") } })).text()).toBe(
      "server",
    )
    const token = Buffer.from("opencode:pw").toString("base64")
    expect(await status(`/api/session?auth_token=${encodeURIComponent(token)}`)).toBe(200)
    expect(await status("/api/session", { authorization: basic(sessionToken("pw")) })).toBe(200)
    // A session token stays valid until the password changes, whatever its timestamp, as on the server.
    const old = sessionToken("pw", true)
    expect(await status("/api/session", { authorization: basic(old) })).toBe(200)
    // The server validates pairing codes and tickets itself.
    expect(await status("/auth/connect/code1")).toBe(200)
    expect(await status("/api/pty/p1/connect?ticket=t")).toBe(200)
    expect(await status("/api/experimental/persistent-pty/p1/connect?ticket=t")).toBe(200)
    expect(await status("/api/experimental/client-mcp?ticket=t")).toBe(200)
    expect(proxy.seen.map((item) => [item.path, item.authorization])).toEqual([
      ["/api/session", basic("pw")],
      [`/api/session?auth_token=${encodeURIComponent(token)}`, null],
      ["/api/session", basic(sessionToken("pw"))],
      ["/api/session", basic(old)],
      ["/auth/connect/code1", null],
      ["/api/pty/p1/connect?ticket=t", null],
      ["/api/experimental/persistent-pty/p1/connect?ticket=t", null],
      ["/api/experimental/client-mcp?ticket=t", null],
    ])
    expect(proxy.seen.every((item) => item.target === "server")).toBe(true)
    expect(await status("/api/session", { authorization: basic("pw"), origin: "https://evil.example" })).toBe(403)
    expect(await status("/api/session", { authorization: basic("pw"), host: "evil.example" })).toBe(403)
  } finally {
    await proxy.close()
  }
})

test("the 4096 proxy maps directories of an old layout (location-aliases.json) for authorized requests only", async () => {
  if (!Bun.which("node")) return
  const proxy = await proxyFixture()
  try {
    // Clients that kept a directory open across a move (Linux -> Mac) still send the old path.
    await Bun.write(`${proxy.home}/location-aliases.json`, JSON.stringify([{ from: "/home/u", to: "/Users/u" }]))
    const send = (directory: string, header: string) =>
      fetch(`${proxy.base}/api/session?${new URLSearchParams({ "location[directory]": directory, limit: "5" })}`, {
        headers: { authorization: basic("pw"), "x-opencode-directory": encodeURIComponent(header) },
      })
    expect((await send("/home/u/Dev/app", "/home/u/Dev/app/sub")).status).toBe(200)
    expect((await send("/home/u2/x", "/home/u")).status).toBe(200)
    const forwarded = proxy.seen.map((entry) => ({
      directory: new URL(entry.path, "http://x").searchParams.get("location[directory]"),
      limit: new URL(entry.path, "http://x").searchParams.get("limit"),
      header: entry.directory === null ? null : decodeURIComponent(entry.directory),
    }))
    expect(forwarded).toEqual([
      { directory: "/Users/u/Dev/app", limit: "5", header: "/Users/u/Dev/app/sub" },
      // Only whole path components match: /home/u2 is not under /home/u.
      { directory: "/home/u2/x", limit: "5", header: "/Users/u" },
    ])
    proxy.seen.length = 0
    const refused = await fetch(`${proxy.base}/api/session?location%5Bdirectory%5D=%2Fhome%2Fu`)
    expect(refused.status).toBe(401)
    expect(proxy.seen).toEqual([])
  } finally {
    await proxy.close()
  }
})

test("the 4096 proxy refuses WebSocket upgrades without credentials and relays authorized ones", async () => {
  if (!Bun.which("node")) return
  const proxy = await proxyFixture()
  try {
    const refused = await proxy.upgrade("/api/event")
    expect(refused.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized")
    expect(refused.toLowerCase()).toContain('www-authenticate: basic realm="secure area"')
    expect((await proxy.upgrade("/api/event", { Authorization: basic("wrong") })).split("\r\n")[0]).toBe(
      "HTTP/1.1 401 Unauthorized",
    )
    expect((await proxy.upgrade("/api/event", { Origin: "https://evil.example" })).split("\r\n")[0] ?? "").toBe("")
    expect(proxy.seen).toEqual([])
    expect((await proxy.upgrade("/api/event", { Authorization: basic("pw") })).split("\r\n")[0]).toBe(
      "HTTP/1.1 101 Switching Protocols",
    )
    expect(await echoed(`ws://127.0.0.1:${proxy.port}/api/event`, { authorization: basic("pw") })).toBe("echo:ping")
    expect(await echoed(`ws://127.0.0.1:${proxy.port}/api/pty/p1/connect?ticket=t`)).toBe("echo:ping")
    expect(proxy.seen.every((item) => item.target === "server")).toBe(true)
  } finally {
    await proxy.close()
  }
})

test("the 4096 proxy forwards /resources to the hub with its ticket only, never the server credentials", async () => {
  if (!Bun.which("node")) return
  const proxy = await proxyFixture()
  try {
    const response = await fetch(`${proxy.base}/resources/x/snapshot?ticket=t`, {
      headers: {
        authorization: basic("pw"),
        cookie: `opencode_session_${proxy.port}=${sessionToken("pw")}`,
      },
    })
    expect(await response.text()).toBe("hub")
    expect(
      await echoed(`ws://127.0.0.1:${proxy.port}/resources/x/stream?ticket=t`, { authorization: basic("pw") }),
    ).toBe("echo:ping")
    expect(proxy.seen).toEqual([
      { target: "hub", path: "/resources/x/snapshot?ticket=t", authorization: null, cookie: null, directory: null },
      { target: "hub", path: "/resources/x/stream?ticket=t", authorization: null, cookie: null, directory: null },
    ])
    expect(
      (await fetch(`${proxy.base}/resources/x/snapshot?ticket=t`, { headers: { origin: "https://evil.example" } }))
        .status,
    ).toBe(403)
  } finally {
    await proxy.close()
  }
})

test("the 4096 proxy fails closed when the server config has no password", async () => {
  if (!Bun.which("node")) return
  for (const config of [{}, { password: "" }]) {
    const proxy = await proxyFixture(config)
    try {
      expect((await fetch(`${proxy.base}/api/session`, { headers: { authorization: basic("") } })).status).toBe(503)
      expect(proxy.seen).toEqual([])
    } finally {
      await proxy.close()
    }
  }
})

function systemdHost(directory: string) {
  const state = { active: true, alive: true, calls: [] as string[], time: 0 }
  const host = {
    directory,
    async run(args: string[]) {
      state.calls.push(args.join(" "))
      if (args[0] === "show")
        return {
          code: 0,
          stdout: `ActiveState=${state.active ? "active" : "inactive"}\nMainPID=${state.active ? 4242 : 0}\n`,
          stderr: "",
        }
      if (args[0] === "stop") state.active = false
      if (args[0] === "start") state.active = true
      return { code: 0, stdout: "", stderr: "" }
    },
    async alive() {
      return state.alive
    },
    now: () => state.time,
    async sleep(ms: number) {
      state.time += ms
      if (state.time >= 1000) state.alive = false
    },
  }
  return { state, host }
}

test("systemd unit runs serve with the login environment and quotes the runtime path", () => {
  const text = unit("/home/u/odd $dir%x")
  expect(text.split("\n")[0]).toBe("# Runtime /home/u/odd $dir%x")
  expect(text).toContain(
    'ExecStart=/bin/sh -c ". /etc/profile >/dev/null 2>&1; exec \\"$$0\\"" "/home/u/odd $$dir%%x/bin/serve"',
  )
  expect(text).toContain("Restart=always")
  // Only the server gets the stop signal: agents' commands in the unit's cgroup (custom:update itself) survive it.
  expect(text).toContain("\nKillMode=process\n")
  expect(text).not.toContain("KillMode=mixed")
  expect(text).toContain("StandardOutput=append:/home/u/odd $dir%%x/logs/server.log")
})

test("systemd installs, starts, waits for the previous process and refuses another runtime", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "systemd-"))
  homes.push(directory)
  const fixtureHost = systemdHost(directory)
  const service = systemd("/runtime", fixtureHost.host)
  await expect(service.start()).rejects.toThrow("is missing")
  expect(await service.pid()).toBeUndefined()
  await service.install!()
  expect(await Bun.file(path.join(directory, unitName)).text()).toBe(unit("/runtime"))
  await service.start()
  expect(fixtureHost.state.calls).toEqual(["daemon-reload", `enable ${unitName}`, `start ${unitName}`])
  expect(await service.pid()).toBe(4242)
  await service.stop()
  expect(fixtureHost.state.time).toBe(1000)
  expect(await service.pid()).toBeUndefined()
  await expect(systemd("/other", fixtureHost.host).stop()).rejects.toThrow("another runtime")
})

test("systemd stop reloads an older unit first, so its KillMode never kills the running custom:update", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "systemd-"))
  homes.push(directory)
  const fixtureHost = systemdHost(directory)
  const service = systemd("/runtime", fixtureHost.host)
  await Bun.write(path.join(directory, unitName), unit("/runtime").replace("KillMode=process", "KillMode=mixed"))
  await service.stop()
  expect(fixtureHost.state.calls).toEqual([
    `show ${unitName} --property=ActiveState,MainPID`,
    "daemon-reload",
    `stop ${unitName}`,
  ])
  expect(await Bun.file(path.join(directory, unitName)).text()).toBe(unit("/runtime"))
  // Already current: no reload.
  fixtureHost.state.active = true
  fixtureHost.state.calls.length = 0
  await service.stop()
  expect(fixtureHost.state.calls).toEqual([`show ${unitName} --property=ActiveState,MainPID`, `stop ${unitName}`])
})

/** A native Mac publisher runs against a temporary home; only launchctl is simulated. */
async function macProxyFixture(options: { program?: string; installed?: boolean; kickstart?: number } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "mac-proxy-"))
  homes.push(root)
  const home = path.join(root, "Users/u")
  const target = path.join(home, ".local/share/opencode-custom-v2/bin/proxy.mjs")
  const plist = path.join(home, "Library/LaunchAgents", `${proxyLabel}.plist`)
  const program = options.program ?? target
  if (options.installed ?? true)
    await Bun.write(
      plist,
      `<plist version="1.0"><dict><key>ProgramArguments</key><array><string>node</string><string>${program}</string></array></dict></plist>`,
    )
  await Bun.write(target, "// old proxy")
  const calls: string[][] = []
  const host = {
    home,
    async mac(args: string[], input?: Uint8Array) {
      calls.push(args)
      if (args[0] === "python3") {
        const child = Bun.spawn(args, { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe" })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        return { code, stdout, stderr }
      }
      if (args[0] === "id") return { code: 0, stdout: "501\n", stderr: "" }
      return { code: options.kickstart ?? 0, stdout: "", stderr: options.kickstart ? "kickstart failed" : "" }
    },
  }
  return { home, target, plist, calls, host }
}

test("a Linux activation sends proxy bytes to a native Mac publisher and restarts the job", async () => {
  const source = await Bun.file(path.join(import.meta.dir, "../script/custom-proxy.mjs")).text()
  const mac = await macProxyFixture()
  expect(await installMacProxy(mac.host)).toBe("proxy updated and restarted")
  expect(await Bun.file(mac.target).text()).toBe(source)
  expect(mac.calls[0]?.slice(0, 2)).toEqual(["python3", "-c"])
  expect(mac.calls[0]?.slice(3)).toEqual(["proxy", mac.home])
  expect(mac.calls.slice(1)).toEqual([
    ["id", "-u"],
    ["launchctl", "kickstart", "-k", `gui/501/${proxyLabel}`],
  ])
  mac.calls.length = 0
  expect(await installMacProxy(mac.host)).toBe("proxy unchanged")
  expect(mac.calls).toHaveLength(1)
})

test("the Mac's proxy is left alone without its job, or when the job runs another proxy; restart failures surface", async () => {
  const missing = await macProxyFixture({ installed: false })
  expect(await installMacProxy(missing.host)).toContain("skipped")
  expect(missing.calls).toHaveLength(1)
  const other = await macProxyFixture({ program: "/elsewhere/bin/proxy.mjs" })
  expect(await installMacProxy(other.host)).toContain("skipped")
  expect(await Bun.file(other.target).text()).toBe("// old proxy")
  const failing = await macProxyFixture({ kickstart: 113 })
  await expect(installMacProxy(failing.host)).rejects.toThrow("restart failed (113)")
})

test("the Linux service installs the Mac's proxy after activation", async () => {
  const service = systemd(
    "/runtime",
    systemdHost(os.tmpdir()).host,
    async () => "hub",
    async () => "proxy ok",
  )
  expect(await service.proxy!()).toBe("proxy ok")
})

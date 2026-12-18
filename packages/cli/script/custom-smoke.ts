// Explicit integration check: only a fresh temporary database and an ephemeral
// loopback port. Runs `serve --service` like the launchd job, registering only in
// its temporary state directory; never discovers or controls an installed service.
// The web UI is checked as the release chose it: run with the OPENCODE_WEB_DIR or
// OPENCODE_CUSTOM_WEB=none the binary was built with, as for custom:prepare.
import { mkdir, mkdtemp, readlink, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { serverConfig } from "./custom-config"
import { artifacts, command, publish, seal, serviceConfigName, verifyWebUi, webUi } from "./custom-release"
import { bundle, bundleRelease } from "./custom-signing"
import { verifyParser } from "./custom-parser-smoke"

const binary = process.argv[2]
if (!binary || !path.isAbsolute(binary))
  throw new Error("Usage: bun script/custom-smoke.ts /absolute/compiled/custom/opencode")
const embedded = !webUi(process.env).flags.includes("--skip-web-ui")
await mkdir(path.join(os.tmpdir(), "opencode"), { recursive: true })
const work = await mkdtemp(path.join(os.tmpdir(), "opencode", "compact-smoke-"))
const env = {
  HOME: `${work}/home`,
  PATH: "/opt/homebrew/bin:/usr/bin:/bin",
  TMPDIR: os.tmpdir(),
  XDG_CONFIG_HOME: `${work}/config`,
  XDG_DATA_HOME: `${work}/data`,
  XDG_STATE_HOME: `${work}/state`,
  XDG_CACHE_HOME: `${work}/cache`,
  OPENCODE_CONFIG_DIR: `${work}/config/opencode`,
  OPENCODE_DB: `${work}/database.sqlite`,
  OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_PASSWORD: "isolated-fixture",
}
const version = (await command([binary, "--version"], work, env)).replace("opencode v", "")
const commit = version.replace("0.0.0-custom.", "")
if (!/^[a-f0-9]{40}$/.test(commit))
  throw new Error(`Expected a commit-versioned custom binary; received ${JSON.stringify(version)}`)
await verifyParser(binary, version)
const release = `${work}/releases/${commit}`
await mkdir(`${release}/plugin`, { recursive: true })
await mkdir(`${work}/home/project`, { recursive: true })
await bundleRelease(work, release, binary)
await command(
  [
    process.execPath,
    "build",
    "script/custom-plugin.ts",
    "--target=bun",
    "--minify",
    `--outfile=${release}/plugin/index.js`,
  ],
  path.resolve(import.meta.dirname, ".."),
  env,
  false,
)
await Bun.write(`${release}/server-config.json`, JSON.stringify(serverConfig(`${release}/plugin`)))
await seal(release, commit)
await publish(work, commit)
const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
const port = listener.port
listener.stop(true)
await Bun.write(`${env.OPENCODE_CONFIG_DIR}/${serviceConfigName}`, JSON.stringify({ password: "isolated-fixture" }), {
  mode: 0o600,
})
const log = Bun.file(`${work}/server.log`)
const child = Bun.spawn(
  [`${release}/bin/opencode`, "serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)],
  {
    cwd: `${work}/home/project`,
    env: {
      ...env,
      // Service mode answers with the managed-service password; a server that used this one would fail auth.
      OPENCODE_PASSWORD: "ignored-by-service-mode",
      OPENCODE_CONFIG_CONTENT: await Bun.file(`${release}/server-config.json`).text(),
    },
    stdin: "ignore",
    stdout: log,
    stderr: log,
  },
)
const headers = {
  authorization: `Basic ${Buffer.from("opencode:isolated-fixture").toString("base64")}`,
  "content-type": "application/json",
}
try {
  for (let attempt = 0; ; attempt++) {
    if (child.exitCode !== null || attempt === 120) throw new Error(`Fixture startup failed: ${work}/server.log`)
    const response = await fetch(`http://127.0.0.1:${port}/api/info`, {
      headers,
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined)
    if (response?.ok) {
      const body = await response.json()
      if (body.version !== version) throw new Error("Server/CLI version mismatch")
      if (!(await Bun.file(`${work}/state/opencode/${serviceConfigName}`).exists()))
        throw new Error("The server did not register as the managed service")
      break
    }
    await Bun.sleep(500)
  }
  const call = async (method: string, input: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/rpc/custom.snippets/${method}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new Error(`Bundled RPC ${method} failed: ${response.status}; ${work}/server.log`)
    return response.json()
  }
  await call("save", { id: "fixture", name: "fixture", description: "", aliases: [], content: "compact bundle" })
  const listed = await call("list", {})
  if (listed.output.items[0]?.content !== "compact bundle") throw new Error("Bundled RPC did not preserve data")
  const invalid = await fetch(`http://127.0.0.1:${port}/api/rpc/custom.snippets/save`, {
    method: "POST",
    headers,
    body: JSON.stringify({ input: { id: "invalid" } }),
  })
  if (invalid.ok) throw new Error("Bundled input validation was bypassed")
  const web = await verifyWebUi(`http://127.0.0.1:${port}`, headers, embedded)
  const files = Array.from(new Bun.Glob("**/*").scanSync({ cwd: release, onlyFiles: true })).sort()
  const expected = [
    ...artifacts.filter((file) => file !== "bin/opencode"),
    "manual-release.json",
    ...["Info.plist", "MacOS/opencode", "_CodeSignature/CodeResources"].map((file) => `${bundle}/Contents/${file}`),
  ].sort()
  if (JSON.stringify(files) !== JSON.stringify(expected)) throw new Error("Unexpected compact release payload")
  if ((await readlink(`${release}/bin/opencode`)) !== `../${bundle}/Contents/MacOS/opencode`)
    throw new Error("bin/opencode must point into the signed bundle")
  console.log(
    JSON.stringify(
      {
        work,
        version,
        files,
        bytes: files.reduce((sum, file) => sum + Bun.file(`${release}/${file}`).size, 0),
        rpc: "save/list/invalid-input passed",
        web,
        health: 200,
      },
      null,
      2,
    ),
  )
} finally {
  child.kill("SIGTERM")
  await child.exited
}
// Keep the measured compact release and logs, remove only the disposable database.
await rm(`${work}/database.sqlite`, { force: true })

import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect } from "effect"
import { ServerProcess } from "@opencode/server/process"
import { WebUi } from "../src/services/web-ui"
import type { AssetMap } from "../src/app-assets"
import { HttpServer } from "effect/http"
import path from "node:path"
import { serverConfig } from "./custom-config"

const root = process.env.OPENCODE_CUSTOM_HOME
const version = process.env.OPENCODE_CUSTOM_COMMIT
if (!root || !version) throw new Error("Set OPENCODE_CUSTOM_HOME and OPENCODE_CUSTOM_COMMIT")
if (!/^[a-f0-9]{40}$/.test(version)) throw new Error("OPENCODE_CUSTOM_COMMIT must be the full source commit SHA")
const password = await Bun.file(`${root}/password`).text()
const source = path.resolve(import.meta.dirname, "../../..")
const plugin = path.join(source, "packages/plugin-app-custom/dist")
// Upstream's web app is the Rune Web bundle (cd packages/desktop && pwsh scripts/web.ps1 -NoServe). Without one the
// server answers the API only.
const web = process.env.OPENCODE_WEB_DIR?.trim() || path.join(source, "packages/desktop/target/web")
const assets: AssetMap = (await Bun.file(path.join(web, "index.html")).exists())
  ? Object.fromEntries(
      await Promise.all(
        Array.from(new Bun.Glob("**/*").scanSync({ cwd: web, onlyFiles: true }))
          .filter((name) => !name.endsWith(".br") && !name.endsWith(".map") && name !== "SHA256SUMS")
          .map(async (name) => [name, new Uint8Array(await Bun.file(path.join(web, name)).arrayBuffer())]),
      ),
    )
  : {}

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* () {
      const transform = yield* WebUi.handler({ assets })
      const server = yield* ServerProcess.start(
        {
          app: { name: "opencode-custom", version, channel: "custom" },
          hostname: "127.0.0.1",
          port: Number(process.env.OPENCODE_CUSTOM_PORT ?? "4177"),
          password: password.trim(),
          database: { path: process.env.OPENCODE_CUSTOM_DB ?? `${root}/data/opencode/custom.db` },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR ?? `${root}/config/opencode`,
            project: process.env.OPENCODE_CUSTOM_SMOKE !== "1",
            content: JSON.stringify(serverConfig(plugin)),
          },
          models: { fetch: process.env.OPENCODE_CUSTOM_SMOKE !== "1" },
        },
        {
          onListen: (address) =>
            Effect.promise(async () => {
              await Bun.write(
                `${root}/server.json`,
                JSON.stringify({ url: HttpServer.formatAddress(address), pid: process.pid, version }),
              )
              return Effect.void
            }),
        },
        transform,
      )
      // launchd supplies /dev/null for stdin; source smoke supervisors still use EOF.
      if (process.env.OPENCODE_CUSTOM_LAUNCHD === "1") return yield* server.shutdown
      const parentClosed = Effect.callback<void>((resume) => {
        const end = () => resume(Effect.void)
        process.stdin.once("end", end)
        process.stdin.resume()
        return Effect.sync(() => {
          process.stdin.off("end", end)
          process.stdin.pause()
        })
      })
      yield* Effect.raceFirst(server.shutdown, parentClosed)
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
)

/**
 * An isolated browse for the checks that need the real thing: its own relay (`browse serve` with its home in a
 * temporary folder and its own port), and a headless Chromium with the unpacked browse extension paired through the
 * official `relay-pairing.json`, plus the passkey companion when asked. Never a relay on 19988, never Alexandre's Chrome.
 * `browse-relay-check.ts` has its own copy of this setup.
 */
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export interface LabOptions {
  /** The browse binary, the unpacked extension of the same version and a Chromium or Chrome for Testing executable. */
  readonly browse: string
  readonly extension: string
  readonly chrome: string
  readonly port: number
  /** The passkey companion (`extension/`), to connect to the resources server on this port. */
  readonly companion?: number
  /** Chromium's DevTools port; none when absent. */
  readonly devtools?: number
}

/** Chrome's ID of an unpacked extension without a manifest key: its path's SHA-256, 32 hex digits spelled a–p. */
const unpackedID = (folder: string) =>
  [...createHash("sha256").update(folder).digest("hex").slice(0, 32)]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("")

/** Starts the lab and points this process's relay client at it; `stop` ends everything and removes its files. */
export async function startLab(options: LabOptions) {
  if (options.port === 19988) throw new Error("Never on browse's default port: a live relay may be there")
  const answers = () =>
    fetch(`http://127.0.0.1:${options.port}/version`).then(
      (response) => response.ok,
      () => false,
    )
  if (await answers()) throw new Error(`Something already answers on ${options.port}`)
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "browse-lab-")))
  const unpacked = path.join(root, "extension")
  await fs.cp(options.extension, unpacked, { recursive: true })
  const companion = path.join(root, "companion")
  if (options.companion !== undefined) {
    await fs.cp(path.join(import.meta.dir, "../extension"), companion, { recursive: true })
    await Bun.write(path.join(companion, "config.json"), JSON.stringify({ port: options.companion }))
  }
  const env = {
    ...process.env,
    OPENCODE_BROWSER_HOME: path.join(root, "browse"),
    OPENCODE_BROWSER_PORT: String(options.port),
    OPENCODE_BROWSER_EXTENSION_ORIGINS: `chrome-extension://${unpackedID(unpacked)}`,
    OPENCODE_BROWSER_AUTO_UPDATE: "off",
  }
  Object.assign(process.env, {
    OPENCODE_BROWSER_HOME: env.OPENCODE_BROWSER_HOME,
    OPENCODE_BROWSER_PORT: env.OPENCODE_BROWSER_PORT,
  })
  const children: { kill: (signal?: NodeJS.Signals) => void }[] = []
  const stop = async () => {
    for (const child of children.toReversed()) child.kill()
    await Bun.sleep(500)
    // A Chrome still starting (or stuck on a prompt) ignores SIGTERM.
    for (const child of children) child.kill("SIGKILL")
    await fs.rm(root, { recursive: true, force: true })
  }
  const start = async () => {
    children.push(Bun.spawn([options.browse, "serve"], { env, stdout: "ignore", stderr: "ignore" }))
    await until(answers, 10_000, "the relay")
    const pair = Bun.spawn([options.browse, "pair", "--wait-seconds", "120"], { env, stdout: "pipe", stderr: "ignore" })
    children.push(pair)
    await Bun.write(
      path.join(unpacked, "relay-pairing.json"),
      JSON.stringify({ code: await pairingCode(pair.stdout), port: options.port }),
    )
    const loaded = [unpacked, ...(options.companion === undefined ? [] : [companion])].join(",")
    children.push(
      Bun.spawn(
        [
          options.chrome,
          "--headless=new",
          `--user-data-dir=${path.join(root, "profile")}`,
          `--disable-extensions-except=${loaded}`,
          `--load-extension=${loaded}`,
          ...(options.devtools === undefined ? [] : [`--remote-debugging-port=${options.devtools}`]),
          // Without these a headless Chrome on macOS waits on a Keychain prompt nobody sees.
          "--use-mock-keychain",
          "--password-store=basic",
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-renderer-backgrounding",
          "--disable-background-timer-throttling",
          "--no-first-run",
          "--no-default-browser-check",
          "--window-size=1280,800",
          "about:blank",
        ],
        { stdout: "ignore", stderr: "ignore" },
      ),
    )
    await until(
      async () => {
        // The relay answers a moment before it writes its token.
        const token = (await Bun.file(path.join(root, "browse/relay-token")).text()).trim()
        return fetch(`http://127.0.0.1:${options.port}/extension/status`, {
          headers: { authorization: `Bearer ${token}` },
        })
          .then((response) => response.json())
          .then((status: { connected?: boolean }) => status.connected === true)
      },
      30_000,
      "the extension to pair",
    )
  }
  await start().catch(async (error: unknown) => {
    await stop()
    throw error
  })
  return { root, stop, relayLog: path.join(root, "browse/logs/relay.log") }
}

/**
 * Put in every page of a check: a headless Chromium paints nothing more on a still page after about a minute, and then
 * browse's `screenshot` never answers.
 */
export const alive = `<i id=alive style="position:fixed;right:0;bottom:0;width:2px;height:2px;background:#eee"></i><script>{let n=0;(function f(){alive.style.opacity=n++%2?1:.9;requestAnimationFrame(f)})()}</script>`

export async function until(condition: () => Promise<boolean> | boolean, timeout: number, what: string) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await Promise.resolve(condition()).catch(() => false)) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

async function pairingCode(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let text = ""
  while (true) {
    const found = /Pairing code: ([0-9A-Z-]+)/.exec(text)?.[1]
    if (found) return found
    const { value, done } = await reader.read()
    if (done) throw new Error("browse pair printed no code")
    text += new TextDecoder().decode(value)
  }
}

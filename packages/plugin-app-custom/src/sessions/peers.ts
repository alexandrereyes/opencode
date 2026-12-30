import { Effect, Option, Schema } from "effect"
import { hubPassword } from "../live-activity/link.js"
import { privateEnv } from "../private-env.js"
import { Sessions } from "./rpc.js"

/** Contract and deployment: `packages/plugin-app-custom/docs/session-peers.md`. */
export const peersVariable = "OPENCODE_SESSION_PEERS"

const Text = Schema.String.check(Schema.isMinLength(1))
const Server = { id: Text, name: Text }
/**
 * Another server and the way this one reaches it: `url`, its API with this server's own password, or `command`, run
 * here with the request's JSON on stdin and the API's answer on stdout, for a server this one cannot open a
 * connection to.
 */
export const Peer = Schema.Union([
  Schema.Struct({ ...Server, url: Text }),
  Schema.Struct({ ...Server, command: Schema.Array(Text).check(Schema.isMinLength(1)) }),
])
export type Peer = typeof Peer.Type
export type Identity = { readonly id: string; readonly name: string }

const decodePeers = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Peer)))
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ output: Sessions.Result })))
const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.String })))

/** The configured servers; undefined when the setting is there and cannot be read. */
export function peerSettings(env: Readonly<Record<string, string | undefined>> = process.env) {
  const value = (privateEnv(peersVariable) ?? env[peersVariable])?.trim()
  return value ? Option.getOrUndefined(decodePeers(value)) : []
}

/** The server an agent named, by ID or name; undefined when it is this one. */
export function findPeer(peers: readonly Peer[], self: Identity, server: string) {
  const wanted = server.trim().toLowerCase()
  const matches = (item: Identity) => item.id.toLowerCase() === wanted || item.name.toLowerCase() === wanted
  if (matches(self)) return Effect.succeed(undefined)
  const peer = peers.find(matches)
  if (peer) return Effect.succeed(peer)
  return Effect.fail(
    new Error(
      `Unknown server ${server}. This one is ${self.name}. ${
        peers.length ? `It reaches: ${peers.map((item) => item.name).join(", ")}.` : "It reaches no other server."
      }`,
    ),
  )
}

/** Runs a session tool on another server and returns its output, undecoded. */
export const callPeer = Effect.fn("Sessions.callPeer")(function* (
  peer: Peer,
  request: Sessions.Call,
  timeoutMs: number,
) {
  const body = JSON.stringify({ input: request })
  const text = yield* Effect.tryPromise({
    try: (signal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      return "url" in peer ? viaUrl(peer.url, body, deadline) : viaCommand(peer.command, body, deadline)
    },
    catch: (error) =>
      new Error(
        `${peer.name} did not answer (${error instanceof Error ? error.message : String(error)}).${
          request.tool === "send"
            ? " The message may have been delivered: read the session there before sending it again."
            : ""
        }`,
      ),
  })
  const answer = Option.getOrUndefined(decodeAnswer(text))
  if (!answer) {
    const failure = Option.getOrUndefined(decodeFailure(text))
    return yield* Effect.fail(
      new Error(
        failure?.type === "rpc.unavailable"
          ? `${peer.name} runs a version without session calls between servers; it needs an update.`
          : `${peer.name} refused the call${failure ? `: ${failure.type}` : ""}.`,
      ),
    )
  }
  if (!answer.output.ok) return yield* Effect.fail(new Error(`${peer.name}: ${answer.output.message}`))
  return answer.output.output
})

async function viaUrl(url: string, body: string, signal: AbortSignal) {
  const password = await hubPassword()
  if (!password) throw new Error("this server has no password to present")
  const response = await fetch(`${url.replace(/\/+$/, "")}/api/rpc/${Sessions.Definition.id}/call`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body,
    signal,
  })
  if (response.status === 401) throw new Error("it refused this server's password")
  return await response.text()
}

async function viaCommand(command: readonly string[], body: string, signal: AbortSignal) {
  const child = Bun.spawn([...command], { stdin: new Blob([body]), stdout: "pipe", stderr: "pipe", signal })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (signal.aborted) throw new Error("timed out")
  // A refused call also exits with an error, with the API's answer on stdout.
  if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim().slice(-300) || `exit code ${code}`)
  return stdout
}

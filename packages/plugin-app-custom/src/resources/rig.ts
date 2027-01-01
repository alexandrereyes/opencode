import { existsSync, watch, type FSWatcher } from "node:fs"
import os from "node:os"
import path from "node:path"
import { optional } from "@opencode/schema/schema"
import { Option, Schema } from "effect"
import type { Entry } from "./adapters/types.js"

/**
 * The rig's devices (`docs/resources.md`, "Rig"): every simulator and emulator an agent gets from the rig is an
 * allocation of its published status, whatever machine runs it. The rig is the only authority: a device is a resource
 * exactly while the rig says so.
 */

export const rigSettings = {
  /** A status older than this says the rig stopped publishing: nothing it lists is trusted. */
  freshMs: 15_000,
  /** The status is read again at least this often, besides whenever its file changes. */
  pollMs: 3_000,
}

const Allocation = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  maquina: Schema.String,
  nome: Schema.String,
  plataforma: Schema.Literals(["ios", "android"]),
  /** `ligando` boots, `desligando` is on its way out; of the others only `ocupado` (a batch runs on it) matters here. */
  estado: Schema.String,
  /** `manual` is a reservation (`rig get`), `test` a batch (`rig run`). */
  modo: Schema.String,
  sessao: optional(Schema.String),
  instancia: optional(Schema.String),
  serial: optional(Schema.String),
  console: optional(Schema.Int),
  udid: optional(Schema.String),
  celular: optional(Schema.Boolean),
})
const Status = Schema.Struct({
  agora: Schema.Number,
  maquinas: Schema.Array(Schema.Struct({ nome: Schema.String, ok: Schema.Boolean })),
  alocacoes: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  /** The machine this copy of the status was written on; older rigs do not say. */
  aqui: optional(Schema.Struct({ nome: Schema.String })),
})
const decodeStatus = Schema.decodeUnknownOption(Status)
const decodeAllocation = Schema.decodeUnknownOption(Allocation)

/** A device as the broker's entry, without the times the broker keeps. */
export type RigDevice = Required<Pick<Entry, "id" | "kind" | "name" | "meta" | "node" | "rig" | "capabilities">> &
  Pick<Entry, "owner">

/** The prefix of a rig device's resource ID; the rest is its allocation ID. */
export const rigPrefix = "rig:"

/**
 * The devices a rig status lists that can be shown, or only this machine's (`here`); none when it is stale, unreadable
 * or older than allocations.
 */
export function project(status: unknown, now: number, here = false): RigDevice[] {
  const decoded = Option.getOrUndefined(decodeStatus(status))
  if (!decoded || now - decoded.agora >= rigSettings.freshMs) return []
  const machines = new Set(decoded.maquinas.filter((machine) => machine.ok).map((machine) => machine.nome))
  // One allocation this version cannot read never hides the others.
  return decoded.alocacoes
    .flatMap((item) => Option.toArray(decodeAllocation(present(item))))
    .filter((item) => item.estado !== "desligando" && !item.celular && machines.has(item.maquina))
    .filter((item) => !here || item.maquina === decoded.aqui?.nome)
    .map(device)
}

/** `null` is how the rig may spell a field it has no value for. */
const present = (item: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(Object.entries(item).filter(([, value]) => value !== null && value !== undefined))

function device(item: typeof Allocation.Type): RigDevice {
  const manual = item.modo === "manual"
  const on = item.estado !== "ligando"
  return {
    id: rigPrefix + item.id,
    kind: item.plataforma === "ios" ? "ios-simulator" : "android-emulator",
    name: item.nome,
    node: item.maquina,
    ...(item.sessao
      ? {
          owner: {
            sessionID: item.sessao,
            // The family is known only where the session lives (`owners.ts`).
            rootSessionID: item.sessao,
            ...(item.instancia ? { instanceID: item.instancia } : {}),
            source: "rig" as const,
          },
        }
      : {}),
    meta:
      item.plataforma === "ios"
        ? { kind: "ios-simulator", udid: item.udid ?? item.nome, name: item.nome, machine: item.maquina }
        : {
            kind: "android-emulator",
            avd: item.nome,
            ...(item.serial ? { serial: item.serial } : {}),
            ...(item.console ? { consolePort: item.console } : {}),
            machine: item.maquina,
          },
    capabilities: { control: manual },
    rig: {
      state: item.estado === "ocupado" || item.modo === "test" ? "agent" : "live",
      live: { stream: on, input: manual && on },
    },
  }
}

/** Where the rig's devices come from; `watch` calls back with the devices now and on every read after. */
export interface RigSource {
  readonly watch: (devices: (devices: readonly RigDevice[]) => void) => () => void
}

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether this server shows the rig's devices: the hub does (`OPENCODE_HUB=1`), any other only when told to
 * (`OPENCODE_RESOURCES_RIG=1`), and none with `OPENCODE_RESOURCES_RIG=0`.
 */
export function rigEnabled(env: Env = process.env) {
  const chosen = env.OPENCODE_RESOURCES_RIG?.trim()
  return chosen === "1" || (chosen !== "0" && env.OPENCODE_HUB?.trim() === "1")
}

export const rigCommand = (env: Env = process.env) => Bun.which("rig", { PATH: env.PATH ?? "" }) ?? undefined

/**
 * The status file the rig server writes on this machine (`RIG_HOME`), all its devices or only the ones `here`. Without
 * the rig, no devices and no errors.
 */
export function rigSource(env: Env = process.env, here = false): RigSource {
  const home = env.RIG_HOME || path.join(env.HOME || os.homedir(), ".local/share/rig")
  return {
    watch: (devices) => {
      let watcher: FSWatcher | undefined
      let reading: Promise<void> | undefined
      let again = false
      let stopped = false
      const read = (): Promise<void> => {
        if (reading) {
          again = true
          return reading
        }
        reading = (async () => {
          const status: unknown = rigCommand(env)
            ? await Bun.file(path.join(home, "status.json"))
                .json()
                .catch(() => undefined)
            : undefined
          if (!stopped) devices(project(status, Date.now(), here))
        })().finally(() => {
          reading = undefined
          if (!again || stopped) return
          again = false
          void read()
        })
        return reading
      }
      // The directory, not the file: the rig replaces the file on every write. It may not exist yet, or go away.
      const follow = () => {
        if (watcher || !existsSync(home)) return
        try {
          watcher = watch(home, (_event, name) => {
            if (name === null || name === "status.json") void read()
          })
          watcher.on("error", () => {
            watcher?.close()
            watcher = undefined
          })
          watcher.unref()
        } catch {
          watcher = undefined
        }
      }
      const poll = setInterval(() => {
        follow()
        void read()
      }, rigSettings.pollMs)
      poll.unref()
      follow()
      void read()
      return () => {
        stopped = true
        clearInterval(poll)
        watcher?.close()
      }
    },
  }
}

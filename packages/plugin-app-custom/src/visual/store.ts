import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { Visual } from "./rpc.js"

const idPattern = /^vis_[A-Za-z0-9_-]+$/
const maxIdLength = 128

export const storeLimits = {
  maxAgeMs: 90 * 24 * 60 * 60 * 1000,
  maxFiles: 1_000,
  staleTempMs: 60 * 60 * 1000,
} as const

export type VisualStoreOptions = {
  readonly root?: string
  readonly maxAgeMs?: number
  readonly maxFiles?: number
  readonly now?: () => number
}

export type SaveVisualInput = {
  readonly title: string
  readonly height: number
  readonly html: string
}

const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Visual.Document))

export function isValidVisualID(id: string): boolean {
  return id.length <= maxIdLength && idPattern.test(id)
}

export function createVisualID(): string {
  return `vis_${randomBytes(12).toString("base64url")}`
}

export function defaultVisualRoot(): string {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  return path.resolve(data, "opencode", "visuals")
}

export function makeVisualStore(options: VisualStoreOptions = {}) {
  const resolveRoot = () => path.resolve(options.root ?? defaultVisualRoot())
  const maxAgeMs = options.maxAgeMs ?? storeLimits.maxAgeMs
  const maxFiles = options.maxFiles ?? storeLimits.maxFiles
  const now = options.now ?? (() => Date.now())

  const put = Effect.fn("Visual.store.put")(function* (input: SaveVisualInput) {
    const id = createVisualID()
    const createdAt = now()
    const record: Visual.Document = {
      id,
      title: input.title,
      height: input.height,
      html: input.html,
      createdAt,
    }
    const root = resolveRoot()
    const target = targetFile(root, id)
    if (!target) return yield* Effect.fail(new Error(`Invalid visual ID: ${id}`))

    yield* Effect.tryPromise(async () => {
      await fs.mkdir(root, { recursive: true, mode: 0o700 })
      const temp = path.join(root, `.${id}.${randomUUID()}.tmp`)
      try {
        await fs.writeFile(temp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 })
        await fs.rename(temp, target)
      } catch (cause) {
        await fs.rm(temp, { force: true }).catch(() => undefined)
        throw cause
      }
    })
    return record
  })

  const get = Effect.fn("Visual.store.get")(function* (id: string) {
    if (!isValidVisualID(id)) return undefined
    const root = resolveRoot()
    const target = targetFile(root, id)
    if (!target) return undefined

    const raw = yield* Effect.tryPromise(async () => {
      const file = Bun.file(target)
      if (!(await file.exists())) return undefined
      return file.text()
    }).pipe(Effect.orElseSucceed(() => undefined))

    if (raw === undefined) return undefined
    const decoded = Option.getOrUndefined(decodeDocument(raw))
    if (!decoded || decoded.id !== id) return undefined
    return decoded
  })

  const prune = Effect.fn("Visual.store.prune")(function* () {
    const root = resolveRoot()
    const cutoff = now() - maxAgeMs
    const tempCutoff = now() - storeLimits.staleTempMs

    yield* Effect.tryPromise(async () => {
      const entries = await fs.readdir(root).catch(() => [] as string[])
      const kept: Array<{ file: string; mtimeMs: number }> = []

      await Promise.all(
        entries.map(async (name) => {
          const file = path.join(root, name)
          const stat = await fs.lstat(file).catch(() => undefined)
          if (!stat || !stat.isFile()) return
          if (name.endsWith(".tmp")) {
            if (stat.mtimeMs < tempCutoff) await fs.rm(file, { force: true })
            return
          }
          if (!name.endsWith(".json")) return
          if (stat.mtimeMs < cutoff) {
            await fs.rm(file, { force: true })
            return
          }
          kept.push({ file, mtimeMs: stat.mtimeMs })
        }),
      )

      if (kept.length <= maxFiles) return
      kept.sort((a, b) => b.mtimeMs - a.mtimeMs)
      await Promise.all(kept.slice(maxFiles).map((item) => fs.rm(item.file, { force: true })))
    })
  })

  return { put, get, prune, root: resolveRoot }
}

function targetFile(root: string, id: string): string | undefined {
  if (!isValidVisualID(id)) return undefined
  const file = path.resolve(root, `${id}.json`)
  if (path.dirname(file) !== root) return undefined
  return file
}

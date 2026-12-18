import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Cause, Context, Effect, Exit, FileSystem as PlatformFileSystem, Layer, Option, Scope } from "effect"
import { TestClock } from "effect/testing"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { filesystem } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileSystem } from "@opencode/core/filesystem"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationActivity } from "@opencode/core/location-activity"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { AbsolutePath } from "@opencode/core/schema"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// A filesystem on which opening `stuck()` never returns, as an autofs trigger whose automounter does not answer
// (macOS `/home`): its metadata can be read, but resolving or listing it waits forever. `reads` counts those waits.
function blocking(stuck: () => string | undefined, reads: { count: number }) {
  const wait = <A, E>(target: string, effect: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      if (target !== stuck()) return effect
      reads.count++
      return Effect.never
    })
  return filesystem.replace(
    Layer.effect(
      PlatformFileSystem.FileSystem,
      Effect.map(PlatformFileSystem.FileSystem, (real) => ({
        ...real,
        realPath: (target: string) => wait(target, real.realPath(target)),
        readDirectory: (...input: Parameters<typeof real.readDirectory>) =>
          wait(input[0], real.readDirectory(...input)),
      })),
    ).pipe(Layer.provide(NodeFileSystem.layer)),
  )
}

const base = [
  Global.node.replace(tempGlobalLayer),
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  offlineModels,
]

describe("a Location whose boot cannot finish", () => {
  it.live("a missing directory is rejected without reading its ancestors", () =>
    Effect.gen(function* () {
      const parent = yield* tmpdirScoped()
      const resolved = yield* Effect.promise(() => fs.realpath(parent.path))
      const reads = { count: 0 }
      const context = yield* Layer.build(
        AppNodeBuilder.build(LocationServiceMap.node, [...base, blocking(() => resolved, reads)]),
      )
      const locations = Context.get(context, LocationServiceMap.Service)
      const missing = Location.Ref.make({ directory: AbsolutePath.make(path.join(resolved, "gone")) })

      const exit = yield* locations
        .contextEffect(missing)
        .pipe(Effect.scoped, Effect.exit, Effect.timeoutOption("10 seconds"))

      // None here is the boot still waiting on the ancestor.
      expect(Option.map(exit, (result) => (Exit.isFailure(result) ? Cause.squash(result.cause) : undefined))).toEqual(
        Option.some(expect.any(FileSystem.DirectoryNotFoundError)),
      )
      expect(reads.count).toBe(0)
      expect(yield* locations.has(missing)).toBe(false)
    }),
  )

  it.live("is not handed out as ready, and does not make the others wait", () =>
    Effect.gen(function* () {
      const [healthy, held] = [yield* tmpdirScoped(), yield* tmpdirScoped()]
      const stuck = yield* Effect.promise(() => fs.realpath(held.path))
      const reads = { count: 0 }
      const context = yield* Layer.build(
        AppNodeBuilder.build(LocationServiceMap.node, [...base, blocking(() => stuck, reads)]),
      )
      const locations = Context.get(context, LocationServiceMap.Service)
      const ready = locations.readyContext
      if (!ready) return yield* Effect.die("the host map reads ready Locations")
      const healthyRef = Location.Ref.make({ directory: AbsolutePath.make(healthy.path) })
      const stuckRef = Location.Ref.make({ directory: AbsolutePath.make(stuck) })

      expect(Option.isNone(yield* ready(healthyRef))).toBe(true)
      yield* locations.contextEffect(healthyRef)
      expect(Option.isSome(yield* ready(healthyRef))).toBe(true)

      // The directory exists, so its boot goes on to read it and never returns.
      yield* locations
        .contextEffect(stuckRef)
        .pipe(Effect.scoped, Effect.exit, Effect.forkScoped({ startImmediately: true }))
      while (reads.count === 0) yield* Effect.sleep("10 millis")
      expect(yield* locations.has(stuckRef)).toBe(true)

      expect(yield* ready(stuckRef).pipe(Effect.timeoutOption("2 seconds"))).toEqual(Option.some(Option.none()))
      expect(yield* locations.cachedContexts(stuckRef).pipe(Effect.timeoutOption("2 seconds"))).toEqual(Option.some([]))
      expect(Option.isSome(yield* ready(healthyRef))).toBe(true)
    }),
  )

  it.effect("does not stop the idle sweep from evicting the others", () =>
    Effect.gen(function* () {
      const [idle, held] = [yield* tmpdirScoped(), yield* tmpdirScoped()]
      const stuck = yield* Effect.promise(() => fs.realpath(held.path))
      const reads = { count: 0 }
      const context = yield* Layer.build(
        AppNodeBuilder.build(LayerNode.group([LocationServiceMap.node, LocationActivity.node]), [
          ...base,
          blocking(() => stuck, reads),
          LocationActivity.node.replace(
            makeGlobalNode({
              service: LocationActivity.Service,
              layer: LocationActivity.layer({ sweepInterval: "1 minute", timeToLive: "5 minutes" }),
              deps: [Bus.node, Job.node, LocationServiceMap.node, SessionExecution.node, SessionStore.node],
            }),
          ),
        ]),
      )
      const locations = Context.get(context, LocationServiceMap.Service)
      const idleRef = Location.Ref.make({ directory: AbsolutePath.make(idle.path) })
      yield* Effect.scoped(locations.contextEffect(idleRef))
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      yield* locations
        .contextEffect(Location.Ref.make({ directory: AbsolutePath.make(stuck) }))
        .pipe(Effect.scoped, Effect.exit, Effect.forkIn(scope, { startImmediately: true }))
      yield* TestClock.withLive(
        Effect.gen(function* () {
          while (reads.count === 0) yield* Effect.sleep("10 millis")
        }),
      )

      yield* TestClock.adjust("10 minutes")
      expect(yield* locations.has(idleRef)).toBe(false)
    }),
  )
})

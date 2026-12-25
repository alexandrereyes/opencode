import type { Plugin } from "@opencode/plugin/effect"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { Resources } from "./rpc.js"

/** A session of this server and its family, as an owner names it. */
export type Known = Pick<Resources.Owner, "sessionID" | "rootSessionID" | "agent" | "title" | "rootTitle">

const cacheMs = 60_000

/** This server's sessions, cached for a minute: lists come with every `changed` event. */
export function knownSessions(ctx: Pick<Plugin.Context, "session">, now: () => number = Date.now) {
  const known = new Map<string, { at: number; value: Known | undefined }>()
  /** Undefined when this server has no such session (deleted, or another server's). */
  const get = (sessionID: string): Effect.Effect<Known | undefined> =>
    Effect.gen(function* () {
      const cached = known.get(sessionID)
      if (cached && now() - cached.at < cacheMs) return cached.value
      // The rig's sessions come from a file: an ID that is not one is a session this server does not have.
      const info = yield* Effect.suspend(() => ctx.session.get({ sessionID: Session.ID.make(sessionID) })).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      const parent = info?.parentID ? yield* get(info.parentID) : undefined
      const rootTitle = parent ? parent.rootTitle : info?.title
      const value: Known | undefined = info && {
        sessionID,
        rootSessionID: parent?.rootSessionID ?? info.parentID ?? sessionID,
        ...(info.agent ? { agent: info.agent } : {}),
        ...(info.title ? { title: info.title } : {}),
        ...(rootTitle ? { rootTitle } : {}),
      }
      known.set(sessionID, { at: now(), value })
      return value
    })
  return get
}

/**
 * Who a resource belongs to, as this server lists it (`docs/resources.md`, "Owners"), with the family and titles only
 * the server that has the session knows. The rig's owner holds while the rig says so; another server's session
 * (`instanceID`) goes out as it came. A browse resource's owner expires into `previousOwner` once its session is gone
 * or has not used it for `limits.ownerIdleMs`, unless it is in use now.
 */
export const present = Effect.fn("Resources.present")(function* (
  resource: Resources.Resource,
  sessions: ReturnType<typeof knownSessions>,
  instanceID: string,
  now: number,
) {
  const { owner, ...rest } = resource
  if (!owner) return resource
  const rig = owner.source === "rig"
  if (rig && owner.instanceID !== undefined && owner.instanceID !== instanceID) return resource
  const known = yield* sessions(owner.sessionID)
  const named: Resources.Owner = {
    ...owner,
    ...known,
    ...(owner.agent ? { agent: owner.agent } : {}),
    source: rig ? "rig" : "command",
  }
  if (rig) return { ...rest, owner: named }
  const busy = resource.state === "agent" || resource.state === "user"
  if (known && (busy || now - resource.lastUsedAt < Resources.limits.ownerIdleMs)) return { ...rest, owner: named }
  return { ...rest, previousOwner: named }
})

# Sessions of other servers

An agent on one OpenCode server can find, read and message a session that lives on another one of Alexandre's servers.
The apps' `@` lists the sessions of every saved server, and a mention of one from another server names that server, so
"ask @MyCreds to…" works from any of them.

## What it does

- The session tools that find, read and message sessions (list, search, read, status, send, wait) take an optional
  server, by ID or name. Without it, or with this server's own, they run here as always.
- With another server's, the same tool runs **there**, with that server's rules: its Mestra, subagent and archived
  sessions are refused in the same way. An answer never travels one server further.
- The other tools stay on their own server on purpose. Archiving, interrupting, renaming, creating sessions and
  answering requests elsewhere were not asked for; adding one is a decision, not an omission to fix.
- A message sent across servers carries the session, agent and server it came from. The receiving agent does not see
  that, as between sessions of one server: whoever wants an answer waits for the session and reads its last reply.
- A server is identified by its `custom.instance` ID, never by address: each app and each server reaches it by its own.

## Decisions

- **Each server knows its own way to the others.** The Mac reaches the Linux server over HTTP on the private network.
  The Linux server cannot open a connection to the Mac, which publishes nothing to it, so it runs a command through the
  existing SSH bridge. A route is therefore an address or a command. A command gets the request on stdin and prints
  the API's answer.
- **No new secret.** An address is called with the caller's own server password, which production's servers share. A
  command authenticates at its destination. A server with another password needs a command route.
- **No new privilege.** Whoever holds a server's password can already do everything these calls do.
- **A failed send is never repeated by the plugin**: the message may have arrived. The error tells the agent to read the
  session first.
- **Tests never inherit the routes.** An agent running a sandbox must not message production's sessions, so sandboxes
  and the package's tests drop them; a sandbox gets routes only with `--session-peers`.

## Configuration

`OPENCODE_SESSION_PEERS`, a JSON array read when the server starts: `id` (the other server's `custom.instance` ID),
`name`, and either `url` or `command`. An invalid value is logged and leaves the server without routes.

On the Mac it goes in the server's private environment, so agent shells do not inherit it:

```json
[{ "id": "6b8ac1a5-6815-4c80-9be1-771f643962b2", "name": "Linux BRS", "url": "http://opencode-svc" }]
```

On the Linux server, in its environment. The command avoids `$`: Swarm interpolates a rendered compose file again on
deploy and refuses it.

```json
[
  {
    "id": "ce6a8d24-3c8e-4fe3-95b1-a904bef1c7ea",
    "name": "MacBook Pro de Alexandre",
    "command": [
      "mac",
      "sh",
      "-c",
      "exec ~/.opencode/bin/opencode api post /api/rpc/custom.sessions/call --data \"`cat`\""
    ]
  }
]
```

Another server: one entry on each server that should reach it, and one on it for each server it should reach.

## Deployment

Any order. A server on an older version answers that it needs an update, and one without routes says it reaches no
other. Update the apps last: a mention from another server is useful only when the conversation's server has the route.

To undo, remove the variable and restart; nothing is stored.

## Limits

- The Mac asleep or off the private network is out of reach; the agent is told so.
- One wait lasts at most two minutes, as on one server; a longer task needs another wait.
- The receiving agent may decline a request it would rather hear from Alexandre himself.

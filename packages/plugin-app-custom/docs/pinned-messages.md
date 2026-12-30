# Pinned messages (`custom.pinned-messages`)

Messages the user pins in a session so that context compaction does not lose them, shared by every client of one server.
Compaction replaces the conversation with a summary, which can drop an exact code, rule or decision; a pinned message
goes back to the model word for word.

## Decisions

- **Nothing is sent while the message is still in the context.** Before compaction a pin costs no tokens and leaves the
  prompt cache alone. The message also goes into the summary as usual.
- **After compaction, the missing pins return on every request as one system message, right after the checkpoint.** That
  place does not move between steps, so the cached prefix survives, and it never falls between a tool call and its
  result. Pinning or unpinning a message that was already compacted takes effect on the next request, and breaks the
  cache once.
- **Only the agent's own requests get them.** A summary request that saw the restored copies would summarize them again
  at each compaction; titles and transient generation do not need them.
- **A pin keeps a copy of the text**, taken when pinned: what the user wrote, with attachments only named
  (`[Anexo: nota.pdf (application/pdf)]`, never their bytes), or the assistant's written text, without reasoning or
  tools. The content of an attachment is therefore not kept.
- **An assistant message can only be pinned once it is finished**, since the copy would keep only the part already
  written. Until then `pin` answers `unsupported_message`.
- **The restored text keeps each message's standing**: the user's words are the user's, the assistant's are not
  instructions from the user, and none of them is a new request, since the work may already be done.
- **Pinned text has no size limit**, per message or per session: the user decides what is worth keeping. It counts
  against the context window on every request after compaction, so very large pins leave less room for the conversation.

## Contract

- `Pin`: `{ messageID, role: "user" | "assistant", createdAt, pinnedAt, preview, textChars }`. Times are epoch
  milliseconds; `preview` is one line of up to 160 characters. The copied text itself is never sent to clients.
- `list({ sessionID })` → `{ revision, pins }`, by `createdAt` and then `messageID`. A session without pins, or an
  unknown one, answers revision 0 and no pins.
- `pin({ sessionID, messageID, client? })` → `{ revision, pin, pins }`. Pinning again changes nothing. Errors:
  `session_not_found`, `message_not_found`, `unsupported_message`, `empty_message`, `limit_exceeded` (`{ limit, max }`).
- `unpin({ sessionID, messageID, client? })` → `{ revision, pins }`. Unpinning what is not pinned changes nothing.
- Event `updated`: `{ sessionID, revision, pins, client? }` after every change, with the whole list. `client` is the
  opaque ID the calling client sent, so it can skip its own change. It reaches clients as
  `rpc.custom.pinned-messages.updated`.
- Limits: `pinsPerSession` 20, IDs up to 128 characters.

## Life of a pin

- **Fork**: the fork gets the pins of the messages it copied, under the copies' IDs, before its first prompt. From then
  on the two sessions' pins are independent.
- **Revert**: committing a revert drops the pins of the messages it removed. Staging one does not. The cleanup follows
  the revert's event, so a prompt sent at that very moment could still carry one of them once.
- **Archive and delete**: the session's pins are removed, without an `updated` event. Unarchiving does not bring them
  back, and the revision starts again at 0.

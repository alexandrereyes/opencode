# Video through the subscription (`video_view`)

A session's model watches and listens to a video file on the server's machine through one direct tool,
`video_view`. The tool is a bridge to the official **Video Understanding** connector of the ChatGPT/Codex apps
server, reached through the LLM proxy and paid by the subscription. It is the same path ChatGPT and the Codex CLI
use.

## Why this path

Measured with real calls through the proxy on 17 and 18/12/2026:

- The subscription backend takes **audio** inside the conversation, but refuses **video** there, both as inline
  media and through the public API's hosted video tool.
- The connector works: it receives a pointer to a file in the account's storage and returns frames as images and
  the audio of the same stretch.

The apps server is an MCP server, but connecting it as one was ruled out:

- It lists hundreds of tools, among them the account's own connectors (mail, repositories, documents). Nothing
  there besides the video tool may be offered to a model or called, and an MCP server has no per-tool filter.
- A tool reached as MCP has its audio saved to a file and described as text, so the model would not hear it.
- The connector reads a file from the account's storage, which needs an upload that MCP does not do.

So the plugin owns one tool that uploads the file, calls the video tool and nothing else, and hands the blocks
back as real media: each frame an image after its time, each audio piece after its range.

## Contract

The tool follows the connector's windows: `start`, `end`, `fps`, `resolution`, `modalities` and `cursor` mean what
they mean there, and are passed on as given. Three differences, each on purpose:

- **`path` instead of a storage pointer.** The apps send a video as a file path in the prompt, and the model
  passes that path. The upload is the tool's business.
- **`resolution` is only the short side.** The connector also takes an exact width and height; one number keeps
  the schema the same for every provider's function calling.
- **Without `modalities`, the tool asks for everything the model can take in.** The connector alone returns
  frames only, and a model that can hear would have to know to ask.

A page holds what the connector puts in it. Observed on 18/12/2026: at most 12 frames and 30 seconds of audio,
in pieces of 10 seconds; the model reads `next_cursor` in the first block and asks for the next page with the same
arguments.

## What leaves the machine

**The video is uploaded to the storage of the subscription account at OpenAI and stays there for seven days.** No
way to delete it earlier was found. This is said in the tool's description, so the model knows the effect, and it
is why the tool asks permission as the action `video_view` with the file's path as the resource: a rule can deny
or ask for it, per path.

Before anything is sent, the tool refuses a path that is not a file, a file above the storage's 512 MB limit, and
a file that does not start as an MP4, MOV or WebM container. MP4, MOV and WebM were verified against the real
connector; an audio-only file in an MP4 container passes this check and is refused by the connector itself.

## Reusing an upload

An upload is kept for the conversation and the exact file (path, size and modification time) until an hour before
its seven days end, so the second window of a video does not send it again. The record survives a restart.

The pointer is never trusted: the file belongs to the account that received it, and the proxy may move a
conversation to another account when the first runs out of quota, which happens often with accounts used in
rotation. When the connector refuses a pointer taken from the record, the record is dropped, the file is sent once
more and the call is repeated once. A file refused right after its own upload is not sent again: the connector
cannot read that file, and repeating would only upload it twice. Arguments the connector refuses never cause
another upload.

## One account for the upload and the call

The upload and the connector call carry the session headers that the conversation's own model requests carry,
taken from those requests as they go out. The proxy keeps the requests of one session on the account that owns its
files, and reads the session from those headers. Copying them, instead of deriving them again, keeps the tool
aligned with whatever the core sends; a subagent, which the core identifies by its parent, therefore shares its
family's uploads.

The conversation itself may be answered by another account. That is fine: frames and audio travel inside the
request, never as a reference to the stored file.

## When the tool is offered

- **Only with the proxy configured** (`OPENCODE_LLM_PROXY_URL`).
- **Only when the apps server lists the video tool.** The plugin looks for it in the background when a Location
  starts, and looks again every five minutes while the answer is no. Nothing waits for that: a request made before
  the answer simply does not have the tool. Locations starting together share one look, because the list is large
  (about 2 MB, 457 tools on 18/12/2026). A yes is remembered across restarts, so a session resumed right after a
  restart has the tool on its first request.
- **Only to models that take images.** A model that cannot see frames gets nothing from the tool, so it is left
  out of that model's requests; the list stays the same for a given model, which keeps the prompt cache.
- **As a direct tool, also in sessions with Code Mode.** A tool called from a script returns its files without
  the text between them, so the frames would arrive without their times.

The connector is released per account, and the account can change during a session. Being listed is therefore not
a promise: a call that finds the tool gone tells the model so and drops the remembered yes, so the next Location
to start looks again.

## Audio

Audio is requested only when the session's model declares audio input. Otherwise the tool returns frames, and
when the audio was asked for or implied, the result says that nothing said or heard in the video is known.
This lets the tool serve sessions of any model that sees images.

The core keeps only the newest audio pieces of a conversation in each request (once there are more than four, the
two newest) and replaces older ones with a note. A video with more than about 40 seconds of audio is therefore
never all audible at once. The description tells the model to write what a result's audio says before the next
call and to answer from those notes. Measured on 18/12/2026 with a 50-second video of five spoken sentences and
GPT-6.3 Astra at low effort, once each: without that sentence the model paged through the video, lost the first
sentences and asked for the same audio again, 12 calls and 148 thousand input tokens for a correct answer; with it,
5 calls and 55 thousand. The limit itself is the core's and was left as it is.

## Failures

Each failure is a tool error in plain words, never a broken session:

| What happened | What the model is told |
| --- | --- |
| The path has no file, is not a video, or is above 512 MB | Which of the three, with the path |
| The proxy or the storage did not answer, or answered an error | What failed, with the proxy's own reason when it gave one (a billing mode that does not cover these routes, for instance) |
| The apps server no longer offers the tool to the account | The connector is unavailable; tell the user and do not guess |
| The connector refused the file | The connector's own message |
| The connector refused the arguments | The connector's own message, and that its contract may have changed |

The connector describes itself as an internal deployment and may change without notice. A changed schema shows up
as the last row; a removed tool as the third.

## Configuration

Hearing depends on the model's declared input: a model whose configuration lists `audio` gets the audio of a
video and can also receive audio attachments. No other setting exists.

## Verifying with real models

A script in this package runs the whole path against the real proxy: it starts a server from the checkout with a
temporary home, database and configuration and nothing of production, sends a prompt with an audio attachment and
prompts naming a video's path (without Code Mode, with it, and with a model that only sees), and prints what each
model answered, the tool calls, the part types of the last request and the tokens. It needs an audio file and a
video file whose contents the reader knows, and stops after a set number of model requests. It reads no credential:
the proxy does not authenticate its clients.

```sh
bun script/e2e-video.ts --audio <file> --video <file> --audio-says <words> --video-says <words>
```

## Not verified

- Videos near the 512 MB limit, and how long the connector takes on a long one.
- The exact refusal for a file that expired or belongs to another account; the tool treats every refusal of a
  reused pointer the same way.
- Accounts without the connector.
- More than one measurement of the long-audio case, other models and higher reasoning efforts.

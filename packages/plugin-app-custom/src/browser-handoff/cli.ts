/**
 * Guards against driving the browser through the `browse` CLI in `shell` while the `browse` MCP server is active
 * (`docs/browser-handoff.md`). A CLI `browse handoff` bypasses the plugin's handoff wait, remote viewer resource, Live
 * Activity, watch and push notifications; CLI page calls also bypass tab tracking and remote-control locks.
 */
import { localCommand } from "../resources/discovery.js"

/** `browse` CLI subcommands that drive the browser and duplicate MCP tools (`status` stays allowed for diagnostics). */
const browserTools = new Set([
  "tabs",
  "handoff",
  "demonstrate",
  "settings",
  "navigate",
  "snapshot",
  "click",
  "fill",
  "type",
  "press",
  "select",
  "hover",
  "drag",
  "scroll",
  "eval",
  "wait_for",
  "dialog",
  "upload",
  "emulate",
  "webmcp",
  "screenshot",
  "screenshot_diff",
  "network",
  "console",
  "recording",
  "execute",
])

const shells = new Set(["sh", "bash", "zsh", "dash", "ksh"])
const prefixes = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"])
const wrappers = new Set(["sudo", "exec", "env", "nohup", "command", "time", "xargs", "nice", "caffeinate"])
const timeoutValueFlags = new Set(["-k", "-s", "--kill-after", "--signal"])

/**
 * The browser-driving `browse` CLI subcommand invoked by `command`, or `undefined` when it runs none (setup/admin
 * commands such as `status`, `update`, `restart`, `--help`, `--version`, remote `ssh`/`docker` commands, data
 * here-documents, or mentions inside arguments of other commands).
 */
export function browseCliSubcommand(command: string): string | undefined {
  return scan(localCommand(command))
}

/** The error returned when a session with `browse` MCP tools tries to run a browser-driving `browse` CLI subcommand. */
export function browseCliRefusal(subcommand: string): string {
  if (subcommand === "handoff" || subcommand === "demonstrate")
    return `Do not run \`browse ${subcommand}\` through the shell: the apps, Live Activity, and notifications only see handoffs from the \`browse\` MCP tool, and the CLI bypasses remote control. Call \`browse_${subcommand}\` (or \`tools.browse.${subcommand}\` in Code Mode) instead.`
  return `Do not drive the browser through the \`browse\` CLI in the shell: this session has the \`browse\` MCP tools, which track tabs, remote control locks, and handoff notifications. Call \`browse_${subcommand}\` (or \`tools.browse.${subcommand}\` in Code Mode) instead.`
}

function scan(command: string): string | undefined {
  let found: string | undefined
  for (const segment of splitSegments(command)) {
    const subcommand = inspectSegment(segment)
    if (!subcommand) continue
    if (subcommand === "handoff" || subcommand === "demonstrate") return subcommand
    found ??= subcommand
  }
  return found
}

function inspectSegment(segment: string): string | undefined {
  const words = tokenize(segment)
  if (words.length === 0) return undefined
  const index = commandIndex(words)
  const word = words[index]
  if (!word) return undefined
  const name = word.split("/").pop() ?? ""
  if (name === "mac") {
    const rest = unwrapMac(words.slice(index + 1))
    return rest.length > 0 ? inspectWords(rest) : undefined
  }
  return inspectWords(words.slice(index))
}

function inspectWords(words: readonly string[]): string | undefined {
  const name = words[0]?.split("/").pop() ?? ""
  const args = words.slice(1)
  if (shells.has(name)) {
    const script = shellCommandArg(args)
    return script ? scan(localCommand(script)) : undefined
  }
  if (name !== "browse") return undefined
  if (args.includes("--help") || args.includes("-h")) return undefined
  const subcommand = args.find((arg) => !arg.startsWith("-"))
  return subcommand && browserTools.has(subcommand) ? subcommand : undefined
}

/** Splits on unquoted shell command separators (`;`, `&`, `|`, `(`, `)`, newline, backtick). */
function splitSegments(command: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: string | undefined
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (quote) {
      if (char === "\\" && quote === '"') {
        index++
        continue
      }
      if (char === quote) quote = undefined
      continue
    }
    if (char === "\\") {
      index++
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (";&|()\n`".includes(char)) {
      const part = command.slice(start, index).trim()
      if (part) segments.push(part)
      start = index + 1
    }
  }
  const tail = command.slice(start).trim()
  if (tail) segments.push(tail)
  return segments
}

/** Tokenizes a simple command up to its first unquoted redirection operator, stripping shell quotes from each token. */
function tokenize(segment: string): string[] {
  const tokens: string[] = []
  let current = ""
  let started = false
  let quote: string | undefined
  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!
    if (quote) {
      if (char === "\\" && quote === '"' && index + 1 < segment.length) {
        current += segment[++index]!
        continue
      }
      if (char === quote) {
        quote = undefined
        continue
      }
      current += char
      continue
    }
    if (char === "<" || char === ">") {
      // A leading fd number like `2>` is part of the redirection, not a command word.
      if (started && !/^\d+$/.test(current)) tokens.push(current)
      return tokens
    }
    if (char === "'" || char === '"') {
      quote = char
      started = true
      continue
    }
    if (char === "\\" && index + 1 < segment.length) {
      current += segment[++index]!
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current)
        current = ""
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

function commandIndex(words: readonly string[]): number {
  let index = 0
  let wrapped = false
  for (; index < words.length; index++) {
    const word = words[index]!
    if (!wrapped && prefixes.has(word)) continue
    if (/^[A-Za-z_]\w*=/.test(word) || wrappers.has(word)) {
      wrapped = true
      continue
    }
    if (word === "timeout") {
      wrapped = true
      index = skipTimeoutArgs(words, index + 1)
      continue
    }
    if (wrapped && word.startsWith("-")) continue
    break
  }
  return index
}

/** Advances past `timeout` options and its duration operand, returning the index of that duration operand. */
function skipTimeoutArgs(words: readonly string[], start: number): number {
  let index = start
  while (index < words.length) {
    const word = words[index]!
    if (timeoutValueFlags.has(word)) {
      index += 2
      continue
    }
    if (word.startsWith("-")) {
      index++
      continue
    }
    return index
  }
  return words.length - 1
}

function unwrapMac(args: readonly string[]): readonly string[] {
  let index = 0
  while (index < args.length) {
    const word = args[index]!
    if (["-t", "--tty", "-T", "--no-tty"].includes(word) || word.startsWith("--cwd=")) {
      index++
      continue
    }
    if (word === "-C" || word === "--cwd") {
      index += 2
      continue
    }
    if (word === "--") {
      index++
      break
    }
    break
  }
  return args.slice(index)
}

function shellCommandArg(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === "--") return undefined
    if (arg === "-o" || arg === "+o") {
      index++
      continue
    }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return args[index + 1]
    if (!arg.startsWith("-")) return undefined
  }
  return undefined
}

import type { Block } from "./connector.js"

/** The text the connector puts before each piece of audio: the range it covers, in seconds. */
const range = /^Audio \[(\d+(?:\.\d+)?)s, (\d+(?:\.\d+)?)s\]$/

const wavTypes = new Set(["audio/wav", "audio/wave", "audio/x-wav"])

type Wav = {
  /** The `fmt ` chunk as sent: sample format, channels, rate and depth. Two pieces join only when it is identical. */
  readonly format: Uint8Array
  readonly samples: Uint8Array
}

/** The format and the samples of a WAV file, or undefined for anything that is not a complete one. */
function read(bytes: Uint8Array): Wav | undefined {
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4))
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunks = (offset: number, format?: Uint8Array): Wav | undefined => {
    if (offset + 8 > bytes.length) return undefined
    const size = view.getUint32(offset + 4, true)
    const body = bytes.subarray(offset + 8, offset + 8 + size)
    if (body.length !== size) return undefined
    if (tag(offset) === "data") return format ? { format, samples: body } : undefined
    // Chunks are padded to an even size.
    return chunks(offset + 8 + size + (size % 2), tag(offset) === "fmt " ? body : format)
  }
  return chunks(12)
}

function write(format: Uint8Array, samples: ReadonlyArray<Uint8Array>) {
  const size = samples.reduce((sum, item) => sum + item.length, 0)
  const bytes = new Uint8Array(20 + format.length + 8 + size)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string) =>
    bytes.set(
      Array.from(text, (char) => char.charCodeAt(0)),
      offset,
    )
  ascii(0, "RIFF")
  view.setUint32(4, bytes.length - 8, true)
  ascii(8, "WAVEfmt ")
  view.setUint32(16, format.length, true)
  bytes.set(format, 20)
  ascii(20 + format.length, "data")
  view.setUint32(24 + format.length, size, true)
  samples.reduce((offset, item) => {
    bytes.set(item, offset)
    return offset + item.length
  }, 28 + format.length)
  return bytes
}

const same = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index])

/**
 * Joins the pieces of audio of one page into one where they follow each other without a gap and share the format,
 * so that a page's audio is one item to whatever counts audio items. The joined piece takes the first one's place
 * and its range says what it covers; frames between the pieces stay where they are. A piece that does not follow the
 * previous one, has another format, or is not a WAV with a readable range is passed on as it came.
 */
export function joinAudio(blocks: ReadonlyArray<Block>): ReadonlyArray<Block> {
  type Run = {
    readonly at: number
    readonly start: string
    end: string
    readonly format: Uint8Array
    samples: Uint8Array[]
  }
  const runs: Run[] = []
  const joined = new Set<number>()
  blocks.forEach((block, index) => {
    const label = blocks[index - 1]
    if (block.type !== "media" || !wavTypes.has(block.mime) || label?.type !== "text") return
    const spoken = range.exec(label.text)
    const wav = spoken ? read(Uint8Array.fromBase64(block.data)) : undefined
    if (!spoken || !wav) return
    const last = runs.at(-1)
    if (last && Number(last.end) === Number(spoken[1]) && same(last.format, wav.format)) {
      last.end = spoken[2]
      last.samples.push(wav.samples)
      joined.add(index - 1).add(index)
      return
    }
    runs.push({ at: index, start: spoken[1], end: spoken[2], format: wav.format, samples: [wav.samples] })
  })
  if (joined.size === 0) return blocks
  const whole = new Map(runs.filter((run) => run.samples.length > 1).map((run) => [run.at, run]))
  return blocks.flatMap((block, index): Block[] => {
    if (joined.has(index)) return []
    const label = whole.get(index + 1)
    if (label) return [{ type: "text", text: `Audio [${label.start}s, ${label.end}s]` }]
    const run = whole.get(index)
    if (run && block.type === "media") return [{ ...block, data: write(run.format, run.samples).toBase64() }]
    return [block]
  })
}

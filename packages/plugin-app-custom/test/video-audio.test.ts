import { expect, test } from "bun:test"
import { joinAudio } from "../src/video/audio"
import type { Block } from "../src/video/connector"

const le = (value: number, bytes: number) => Array.from({ length: bytes }, (_, index) => (value >> (8 * index)) & 0xff)
const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0))

/** A 16-bit mono PCM WAV with these sample bytes, as the connector sends its pieces; `list` adds a chunk before the samples. */
const wav = (samples: number[], options: { rate?: number; list?: boolean } = {}) => {
  const rate = options.rate ?? 24_000
  const format = [...le(1, 2), ...le(1, 2), ...le(rate, 4), ...le(rate * 2, 4), ...le(2, 2), ...le(16, 2)]
  const body = [
    ...ascii("WAVEfmt "),
    ...le(format.length, 4),
    ...format,
    // An odd-sized chunk, padded to an even size as the format requires.
    ...(options.list ? [...ascii("LIST"), ...le(3, 4), 1, 2, 3, 0] : []),
    ...ascii("data"),
    ...le(samples.length, 4),
    ...samples,
  ]
  return new Uint8Array([...ascii("RIFF"), ...le(body.length, 4), ...body]).toBase64()
}

const audio = (start: string, end: string, data: string, mime = "audio/wav"): Block[] => [
  { type: "text", text: `Audio [${start}s, ${end}s]` },
  { type: "media", mime, data },
]
const frame = (second: number): Block[] => [
  { type: "text", text: `Frame at ${second}.000000000 seconds.` },
  { type: "media", mime: "image/png", data: "AAAA" },
]
const metadata: Block = { type: "text", text: '{"next_cursor":null}' }

test("pieces that follow each other become one audio in the first one's place, with the range they cover", () => {
  const page = [
    metadata,
    ...frame(0),
    ...frame(5),
    ...audio("0.000", "10.000", wav([1, 2, 3, 4])),
    ...frame(10),
    ...audio("10.000", "20.000", wav([5, 6], { list: true })),
    ...frame(20),
    ...audio("20.000", "27.500", wav([7, 8, 9, 10, 11, 12])),
    ...frame(25),
  ]
  expect(joinAudio(page)).toEqual([
    metadata,
    ...frame(0),
    ...frame(5),
    // Byte for byte the file a single piece with all the samples would be.
    ...audio("0.000", "27.500", wav([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])),
    ...frame(10),
    ...frame(20),
    ...frame(25),
  ])
})

test("a gap starts a new audio, and the pieces after it join among themselves", () => {
  const page = [
    ...audio("0.000", "10.000", wav([1, 2])),
    ...audio("10.000", "20.000", wav([3, 4])),
    ...audio("25.000", "35.000", wav([5, 6])),
    ...audio("35.000", "40.000", wav([7, 8])),
  ]
  expect(joinAudio(page)).toEqual([
    ...audio("0.000", "20.000", wav([1, 2, 3, 4])),
    ...audio("25.000", "40.000", wav([5, 6, 7, 8])),
  ])
})

test.each([
  ["a gap", audio("12.000", "20.000", wav([3, 4]))],
  ["another sample rate", audio("10.000", "20.000", wav([3, 4], { rate: 48_000 }))],
  ["a type that is not WAV", audio("10.000", "20.000", wav([3, 4]), "audio/mpeg")],
  ["bytes that are not a WAV file", audio("10.000", "20.000", new Uint8Array([1, 2, 3, 4, 5, 6]).toBase64())],
  [
    "a WAV cut short",
    audio(
      "10.000",
      "20.000",
      Uint8Array.fromBase64(wav([3, 4, 5, 6]))
        .subarray(0, 46)
        .toBase64(),
    ),
  ],
  [
    "a range that cannot be read",
    [
      { type: "text", text: "Audio, second part" } as const,
      { type: "media", mime: "audio/wav", data: wav([3, 4]) } as const,
    ],
  ],
])("a piece with %s is passed on as it came", (_, second) => {
  const page = [metadata, ...audio("0.000", "10.000", wav([1, 2])), ...frame(10), ...second]
  expect(joinAudio(page)).toEqual(page)
})

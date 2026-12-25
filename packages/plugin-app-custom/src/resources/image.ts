/** Converts an image to JPEG, shrunk to `maxWidth` pixels wide when given. */
export async function jpeg(data: Uint8Array<ArrayBuffer>, maxWidth?: number) {
  const image = new Bun.Image(data)
  // Copied into a plain ArrayBuffer, which frames and responses require.
  return new Uint8Array(await (maxWidth ? image.resize(maxWidth) : image).jpeg({ quality: 70 }).bytes())
}

/** Pixel size of a PNG or baseline/progressive JPEG, without decoding it. */
export function size(data: Uint8Array) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (data.byteLength > 24 && view.getUint32(0) === 0x89504e47)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  if (data.byteLength < 4 || view.getUint16(0) !== 0xffd8) return undefined
  const sof = (marker: number) => marker >= 0xffc0 && marker <= 0xffcf && ![0xffc4, 0xffc8, 0xffcc].includes(marker)
  for (let offset = 2; offset + 9 < data.byteLength; ) {
    const marker = view.getUint16(offset)
    const length = view.getUint16(offset + 2)
    if (sof(marker)) return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) }
    offset += 2 + length
  }
  return undefined
}

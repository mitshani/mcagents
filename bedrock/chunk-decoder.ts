/**
 * Binary decoder for Bedrock Edition v8 / v9 subchunks and inline `level_chunk` payloads.
 *
 * Supports:
 * - Runtime-ID paletted storages (including 32-bit FNV-1a block state hashes in BDS 1.19.80–1.26+)
 * - 0-bit single-value storages, 1..16-bit word-aligned bit-packed storages, and empty/copy layers
 * - Multi-layer storage (layer 0 = main blocks, layer 1 = waterlogging liquid)
 */

export interface DecodedSubchunk {
  version: number
  subchunkY: number | null
  layers: Int32Array[]
  bytesRead: number
}

function readVarInt(buf: Buffer, off: number): [number, number] {
  let res = 0
  let shift = 0
  while (off < buf.length) {
    const b = buf[off++]!
    res |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) break
    shift += 7
    if (shift > 35) throw new Error('varint overflow')
  }
  return [res >>> 0, off]
}

function readZigZag32(buf: Buffer, off: number): [number, number] {
  const [v, next] = readVarInt(buf, off)
  return [(v >>> 1) ^ -(v & 1), next]
}

/** Skip a single little-endian network NBT root compound (for persistent palette fallback). */
function skipNbtCompound(buf: Buffer, off: number): number {
  const skipTag = (tagType: number, pos: number): number => {
    switch (tagType) {
      case 0:
        return pos
      case 1:
        return pos + 1
      case 2:
        return pos + 2
      case 3:
        return pos + 4
      case 4:
        return pos + 8
      case 5:
        return pos + 4
      case 6:
        return pos + 8
      case 7: {
        const [len, next] = readZigZag32(buf, pos)
        return next + len
      }
      case 8: {
        const [len, next] = readVarInt(buf, pos)
        return next + len
      }
      case 9: {
        const elemType = buf[pos++]!
        const [len, next] = readZigZag32(buf, pos)
        let cur = next
        for (let i = 0; i < len; i++) cur = skipTag(elemType, cur)
        return cur
      }
      case 10: {
        let cur = pos
        while (cur < buf.length) {
          const childType = buf[cur++]!
          if (childType === 0) break
          const [nameLen, afterName] = readVarInt(buf, cur)
          cur = skipTag(childType, afterName + nameLen)
        }
        return cur
      }
      case 11: {
        const [len, next] = readZigZag32(buf, pos)
        let cur = next
        for (let i = 0; i < len; i++) [, cur] = readZigZag32(buf, cur)
        return cur
      }
      case 12: {
        const [len, next] = readZigZag32(buf, pos)
        let cur = next
        for (let i = 0; i < len; i++) {
          while (cur < buf.length && (buf[cur++]! & 0x80) !== 0) {}
        }
        return cur
      }
      default:
        throw new Error(`unknown NBT tag ${tagType}`)
    }
  }
  const rootType = buf[off++]!
  if (rootType === 0) return off
  const [nameLen, afterName] = readVarInt(buf, off)
  return skipTag(rootType, afterName + nameLen)
}

/**
 * Decode a single Bedrock subchunk starting at `startOffset`.
 * Block index inside each 4096-entry layer is `(lx << 8) | (lz << 4) | ly` (Bedrock XZY order).
 */
export function decodeSubchunk(buf: Buffer, startOffset = 0, fallbackRuntimeId = 0): DecodedSubchunk {
  let off = startOffset
  if (off >= buf.length) {
    return { version: 9, subchunkY: null, layers: [new Int32Array(4096).fill(fallbackRuntimeId)], bytesRead: 0 }
  }

  const version = buf[off++]!
  let layerCount = 1
  let subchunkY: number | null = null

  if (version === 8 || version === 9) {
    layerCount = buf[off++]!
    if (version === 9) {
      subchunkY = buf.readInt8(off++)
    }
  } else if (version === 1) {
    layerCount = 1
  } else {
    throw new Error(`unsupported Bedrock subchunk version ${version}`)
  }

  const layers: Int32Array[] = []

  for (let layer = 0; layer < layerCount; layer++) {
    if (off >= buf.length) break
    const header = buf[off++]!
    const isRuntime = (header & 1) === 1
    const bitsPerBlock = header >> 1

    const blocks = new Int32Array(4096)

    // 0x7f (bitsPerBlock === 127) means "copy from previous / empty"
    if (bitsPerBlock === 127) {
      blocks.fill(fallbackRuntimeId)
      layers.push(blocks)
      continue
    }

    if (bitsPerBlock === 0) {
      if (isRuntime) {
        const [val, next] = readZigZag32(buf, off)
        off = next
        blocks.fill(val)
      } else {
        off = skipNbtCompound(buf, off)
        blocks.fill(fallbackRuntimeId)
      }
      layers.push(blocks)
      continue
    }

    const blocksPerWord = Math.floor(32 / bitsPerBlock)
    const wordCount = Math.ceil(4096 / blocksPerWord)
    const mask = (1 << bitsPerBlock) - 1
    const indices = new Uint16Array(4096)

    let idx = 0
    for (let w = 0; w < wordCount; w++) {
      const word = buf.readUInt32LE(off)
      off += 4
      for (let i = 0; i < blocksPerWord && idx < 4096; i++) {
        indices[idx++] = (word >>> (i * bitsPerBlock)) & mask
      }
    }

    if (isRuntime) {
      const [paletteLen, next] = readZigZag32(buf, off)
      off = next
      const palette = new Int32Array(paletteLen)
      for (let i = 0; i < paletteLen; i++) {
        const [rid, after] = readZigZag32(buf, off)
        off = after
        palette[i] = rid
      }
      for (let i = 0; i < 4096; i++) {
        blocks[i] = palette[indices[i]!] ?? fallbackRuntimeId
      }
    } else {
      const paletteLen = buf.readInt32LE(off)
      off += 4
      for (let i = 0; i < paletteLen; i++) {
        off = skipNbtCompound(buf, off)
      }
      blocks.fill(fallbackRuntimeId)
    }

    layers.push(blocks)
  }

  if (layers.length === 0) {
    layers.push(new Int32Array(4096).fill(fallbackRuntimeId))
  }

  return { version, subchunkY, layers, bytesRead: off - startOffset }
}

/**
 * Decode inline subchunks from a `level_chunk` packet when `sub_chunk_count > 0`
 * (used when server sends inline chunks instead of `subchunk_request` mode).
 */
export function decodeLevelChunkInline(
  payload: Buffer,
  subChunkCount: number,
  minSubchunkY = -4,
  fallbackRuntimeId = 0,
): Map<number, Int32Array[]> {
  const result = new Map<number, Int32Array[]>()
  let off = 0
  for (let i = 0; i < subChunkCount && off < payload.length; i++) {
    const dec = decodeSubchunk(payload, off, fallbackRuntimeId)
    if (dec.bytesRead <= 0) break
    off += dec.bytesRead
    const sy = dec.subchunkY ?? minSubchunkY + i
    result.set(sy, dec.layers)
  }
  return result
}

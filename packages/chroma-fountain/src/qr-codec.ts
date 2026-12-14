import { rsDecode, rsEncode } from './reed-solomon'

export interface QrVersionSpec {
  readonly version: number
  readonly size: number
  readonly eccPerBlock: number
  readonly group1Blocks: number
  readonly group1Data: number
  readonly group2Blocks: number
  readonly group2Data: number
  readonly totalDataCodewords: number
  readonly totalCodewords: number
  readonly maxBytePayload: number
  readonly alignPositions: readonly number[]
}

const ECC_L_TABLE: readonly (readonly [number, number, number, number, number])[] = [
  [7, 1, 19, 0, 0],
  [10, 1, 34, 0, 0],
  [15, 1, 55, 0, 0],
  [20, 1, 80, 0, 0],
  [26, 1, 108, 0, 0],
  [18, 2, 68, 0, 0],
  [20, 2, 78, 0, 0],
  [24, 2, 97, 0, 0],
  [30, 2, 116, 0, 0],
  [18, 2, 68, 2, 69],
  [20, 4, 81, 0, 0],
  [24, 2, 92, 2, 93],
  [26, 4, 107, 0, 0],
  [30, 3, 115, 1, 116],
  [22, 5, 87, 1, 88],
  [24, 5, 98, 1, 99],
  [28, 1, 107, 5, 108],
  [30, 5, 120, 1, 121],
  [28, 3, 113, 4, 114],
  [28, 3, 107, 5, 108],
  [28, 4, 116, 4, 117],
  [28, 2, 111, 7, 112],
  [30, 4, 121, 5, 122],
  [30, 6, 117, 4, 118],
  [26, 8, 106, 4, 107],
  [28, 10, 114, 2, 115],
  [30, 8, 122, 4, 123],
  [30, 3, 117, 10, 118],
  [30, 7, 116, 7, 117],
  [30, 5, 115, 10, 116],
  [30, 13, 115, 3, 116],
  [30, 17, 115, 0, 0],
  [30, 17, 115, 1, 116],
  [30, 13, 115, 6, 116],
  [30, 12, 121, 7, 122],
  [30, 6, 121, 14, 122],
  [30, 17, 122, 4, 123],
  [30, 4, 122, 18, 123],
  [30, 20, 117, 4, 118],
  [30, 19, 118, 6, 119],
]

function computeAlignmentPositions(version: number): readonly number[] {
  if (version === 1)
    return []
  const size = 17 + 4 * version
  const count = Math.floor(version / 7) + 2
  const step = version === 32
    ? 26
    : Math.ceil((size - 13) / (2 * count - 2)) * 2
  const positions: number[] = [6]
  for (let pos = size - 7; positions.length < count; pos -= step)
    positions.splice(1, 0, pos)
  return positions
}

export const QR_VERSION_SPECS: readonly QrVersionSpec[] = ECC_L_TABLE.map((entry, idx) => {
  const version = idx + 1
  const size = 17 + 4 * version
  const [eccPerBlock, group1Blocks, group1Data, group2Blocks, group2Data] = entry
  const totalDataCodewords = group1Blocks * group1Data + group2Blocks * group2Data
  const totalBlocks = group1Blocks + group2Blocks
  const totalCodewords = totalDataCodewords + totalBlocks * eccPerBlock
  const headerBits = version <= 9 ? 12 : 20
  const maxBytePayload = Math.floor((totalDataCodewords * 8 - headerBits) / 8)
  return {
    version,
    size,
    eccPerBlock,
    group1Blocks,
    group1Data,
    group2Blocks,
    group2Data,
    totalDataCodewords,
    totalCodewords,
    maxBytePayload,
    alignPositions: computeAlignmentPositions(version),
  }
})

export const QR_MAX_BYTE_PAYLOAD = QR_VERSION_SPECS[QR_VERSION_SPECS.length - 1]!.maxBytePayload

export function getQrVersionSpec(version: number): QrVersionSpec | undefined {
  if (!Number.isInteger(version) || version < 1 || version > 40)
    return undefined
  return QR_VERSION_SPECS[version - 1]
}

export function selectMinQrVersion(payloadBytes: number): number {
  for (const spec of QR_VERSION_SPECS) {
    if (payloadBytes <= spec.maxBytePayload)
      return spec.version
  }
  throw new RangeError(`Payload ${payloadBytes} exceeds QR v40-L limit ${QR_MAX_BYTE_PAYLOAD}`)
}

const FORMAT_MASK = 0x5412

function getMaskBit(mask: number, x: number, y: number): number {
  switch (mask) {
    case 0:
      return ((x + y) & 1) === 0 ? 1 : 0
    case 1:
      return (y & 1) === 0 ? 1 : 0
    case 2:
      return x % 3 === 0 ? 1 : 0
    case 3:
      return (x + y) % 3 === 0 ? 1 : 0
    case 4:
      return (((Math.floor(y / 2) + Math.floor(x / 3)) & 1) === 0) ? 1 : 0
    case 5:
      return ((x * y) % 2 + (x * y) % 3) === 0 ? 1 : 0
    case 6:
      return ((((x * y) % 2 + (x * y) % 3) & 1) === 0) ? 1 : 0
    case 7:
      return ((((x + y) % 2 + (x * y) % 3) & 1) === 0) ? 1 : 0
    default:
      return 0
  }
}

function computeFormatBits(eccFormatBits: number, mask: number): number {
  const data = (eccFormatBits << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++)
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ FORMAT_MASK
}

function computeVersionBits(version: number): number {
  let rem = version
  for (let i = 0; i < 12; i++)
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
  return (version << 12) | rem
}

const VALID_FORMAT_CODES: Array<{ bits: number, eccFormatBits: number, mask: number }> = []
for (let eccBits = 0; eccBits < 4; eccBits++) {
  for (let mask = 0; mask < 8; mask++) {
    VALID_FORMAT_CODES.push({
      bits: computeFormatBits(eccBits, mask),
      eccFormatBits: eccBits,
      mask,
    })
  }
}

const VALID_VERSION_CODES: Array<{ bits: number, version: number }> = []
for (let v = 7; v <= 40; v++) {
  VALID_VERSION_CODES.push({
    bits: computeVersionBits(v),
    version: v,
  })
}

function popcount(n: number): number {
  let v = n >>> 0
  let count = 0
  while (v !== 0) {
    v &= v - 1
    count++
  }
  return count
}

function decodeFormatBits(raw15: number): { eccFormatBits: number, mask: number } | null {
  let bestDist = 4
  let bestEntry: { eccFormatBits: number, mask: number } | null = null
  for (const entry of VALID_FORMAT_CODES) {
    const dist = popcount((raw15 & 0x7FFF) ^ entry.bits)
    if (dist < bestDist) {
      bestDist = dist
      bestEntry = entry
      if (dist === 0)
        break
    }
  }
  return bestEntry
}

export function decodeVersionBits(raw18: number): number | null {
  let bestDist = 4
  let bestVersion: number | null = null
  for (const entry of VALID_VERSION_CODES) {
    const dist = popcount((raw18 & 0x3FFFF) ^ entry.bits)
    if (dist < bestDist) {
      bestDist = dist
      bestVersion = entry.version
      if (dist === 0)
        break
    }
  }
  return bestVersion
}

interface QrTemplate {
  readonly spec: QrVersionSpec
  readonly baseModules: Uint8Array
  readonly dataCoords: Int32Array
  readonly maskBits: readonly Uint8Array[]
  readonly blockDataLengths: readonly number[]
}

const TEMPLATE_CACHE = new Map<number, QrTemplate>()

function buildTemplate(version: number): QrTemplate {
  const cached = TEMPLATE_CACHE.get(version)
  if (cached)
    return cached

  const spec = getQrVersionSpec(version)
  if (!spec)
    throw new RangeError(`Unsupported QR version ${version}`)

  const { size, alignPositions } = spec
  const isFunction = new Uint8Array(size * size)
  const baseModules = new Uint8Array(size * size)

  const setFn = (x: number, y: number, dark: boolean) => {
    const idx = y * size + x
    isFunction[idx] = 1
    baseModules[idx] = dark ? 1 : 0
  }

  for (let i = 0; i < size; i++) {
    setFn(6, i, (i & 1) === 0)
    setFn(i, 6, (i & 1) === 0)
  }

  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const xx = cx + dx
        const yy = cy + dy
        if (xx >= 0 && xx < size && yy >= 0 && yy < size) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy))
          setFn(xx, yy, dist !== 2 && dist !== 4)
        }
      }
    }
  }

  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  const alignCount = alignPositions.length
  for (let i = 0; i < alignCount; i++) {
    for (let j = 0; j < alignCount; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === alignCount - 1) || (i === alignCount - 1 && j === 0))
        continue
      const cx = alignPositions[i]!
      const cy = alignPositions[j]!
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++)
          setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }

  for (let i = 0; i <= 5; i++)
    setFn(8, i, false)
  setFn(8, 7, false)
  setFn(8, 8, false)
  setFn(7, 8, false)
  for (let i = 9; i < 15; i++)
    setFn(14 - i, 8, false)
  for (let i = 0; i < 8; i++)
    setFn(size - 1 - i, 8, false)
  for (let i = 8; i < 15; i++)
    setFn(8, size - 15 + i, false)
  setFn(8, size - 8, true)

  if (version >= 7) {
    const versionBits = computeVersionBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = ((versionBits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }

  const coords: number[] = []
  for (let right = size - 1; right >= 1; right -= 2) {
    const colRight = right === 6 ? 5 : right
    if (right === 6)
      right = 5
    const upward = ((colRight + 1) & 2) === 0
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert
      for (let j = 0; j < 2; j++) {
        const x = colRight - j
        const idx = y * size + x
        if (isFunction[idx] === 0)
          coords.push(idx)
      }
    }
  }

  const dataCoords = new Int32Array(coords)
  const maskBits: Uint8Array[] = Array.from({ length: 8 }, (_, mask) => {
    const bits = new Uint8Array(dataCoords.length)
    for (let i = 0; i < dataCoords.length; i++) {
      const idx = dataCoords[i]!
      const y = Math.floor(idx / size)
      const x = idx - y * size
      bits[i] = getMaskBit(mask, x, y)
    }
    return bits
  })

  const blockDataLengths: number[] = []
  for (let i = 0; i < spec.group1Blocks; i++)
    blockDataLengths.push(spec.group1Data)
  for (let i = 0; i < spec.group2Blocks; i++)
    blockDataLengths.push(spec.group2Data)

  const template: QrTemplate = {
    spec,
    baseModules,
    dataCoords,
    maskBits,
    blockDataLengths,
  }
  TEMPLATE_CACHE.set(version, template)
  return template
}

function writeFormatModules(modules: Uint8Array, size: number, eccFormatBits: number, mask: number): void {
  const formatBits = computeFormatBits(eccFormatBits, mask)
  const setBit = (x: number, y: number, bit: number) => {
    modules[y * size + x] = bit
  }

  for (let i = 0; i <= 5; i++)
    setBit(8, i, (formatBits >>> i) & 1)
  setBit(8, 7, (formatBits >>> 6) & 1)
  setBit(8, 8, (formatBits >>> 7) & 1)
  setBit(7, 8, (formatBits >>> 8) & 1)
  for (let i = 9; i < 15; i++)
    setBit(14 - i, 8, (formatBits >>> i) & 1)

  for (let i = 0; i < 8; i++)
    setBit(size - 1 - i, 8, (formatBits >>> i) & 1)
  for (let i = 8; i < 15; i++)
    setBit(8, size - 15 + i, (formatBits >>> i) & 1)
}

export interface EncodedQrMatrix {
  readonly version: number
  readonly size: number
  readonly mask: number
  readonly modules: Uint8Array
}

export interface EncodeQrOptions {
  version?: number
  mask?: number
}

export function encodeQrRawBytes(payload: Uint8Array, options: EncodeQrOptions = {}): EncodedQrMatrix {
  const version = options.version ?? selectMinQrVersion(payload.length)
  const mask = (options.mask ?? 0) & 7
  const template = buildTemplate(version)
  const { spec, blockDataLengths } = template

  if (payload.length > spec.maxBytePayload)
    throw new RangeError(`Payload ${payload.length} exceeds QR v${version}-L byte limit ${spec.maxBytePayload}`)

  const dataCodewords = new Uint8Array(spec.totalDataCodewords)
  let bitPos = 0

  const writeBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      if ((val >>> i) & 1)
        dataCodewords[bitPos >>> 3] = dataCodewords[bitPos >>> 3]! | (1 << (7 - (bitPos & 7)))
      bitPos++
    }
  }

  writeBits(0b0100, 4)
  writeBits(payload.length, version <= 9 ? 8 : 16)
  for (let i = 0; i < payload.length; i++)
    writeBits(payload[i]!, 8)

  const capacityBits = spec.totalDataCodewords * 8
  bitPos += Math.min(4, capacityBits - bitPos)
  if ((bitPos & 7) !== 0)
    bitPos += 8 - (bitPos & 7)

  let padByte = 0xEC
  for (let byteIdx = bitPos >>> 3; byteIdx < spec.totalDataCodewords; byteIdx++) {
    dataCodewords[byteIdx] = padByte
    padByte ^= 0xEC ^ 0x11
  }

  const blocks: Uint8Array[] = []
  let offset = 0
  for (const dataLen of blockDataLengths) {
    const slice = dataCodewords.subarray(offset, offset + dataLen)
    blocks.push(rsEncode(slice, spec.eccPerBlock))
    offset += dataLen
  }

  const maxBlockData = Math.max(spec.group1Data, spec.group2Data)
  const interleaved = new Uint8Array(spec.totalCodewords)
  let outPos = 0
  for (let i = 0; i < maxBlockData; i++) {
    for (let b = 0; b < blockDataLengths.length; b++) {
      if (i < blockDataLengths[b]!)
        interleaved[outPos++] = blocks[b]![i]!
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (let b = 0; b < blockDataLengths.length; b++)
      interleaved[outPos++] = blocks[b]![blockDataLengths[b]! + i]!
  }

  const modules = template.baseModules.slice()
  writeFormatModules(modules, spec.size, 1, mask)

  const coords = template.dataCoords
  const maskBits = template.maskBits[mask]!
  const bitCapacity = spec.totalCodewords * 8
  for (let i = 0; i < coords.length; i++) {
    const bit = i < bitCapacity ? ((interleaved[i >>> 3]! >>> (7 - (i & 7))) & 1) : 0
    modules[coords[i]!] = bit ^ maskBits[i]!
  }

  return {
    version,
    size: spec.size,
    mask,
    modules,
  }
}

export function qrModulesToBooleanMatrix(encoded: EncodedQrMatrix): boolean[][] {
  const { size, modules } = encoded
  const rows: boolean[][] = Array.from({ length: size })
  for (let y = 0; y < size; y++) {
    const row: boolean[] = Array.from({ length: size })
    const rowOffset = y * size
    for (let x = 0; x < size; x++)
      row[x] = modules[rowOffset + x] === 1
    rows[y] = row
  }
  return rows
}

function readFormatFromMatrix(modules: Uint8Array, size: number): { eccFormatBits: number, mask: number } | null {
  const get = (x: number, y: number) => modules[y * size + x]! & 1

  let copy1 = 0
  for (let i = 0; i <= 5; i++)
    copy1 |= get(8, i) << i
  copy1 |= get(8, 7) << 6
  copy1 |= get(8, 8) << 7
  copy1 |= get(7, 8) << 8
  for (let i = 9; i < 15; i++)
    copy1 |= get(14 - i, 8) << i

  const decoded1 = decodeFormatBits(copy1)
  if (decoded1)
    return decoded1

  let copy2 = 0
  for (let i = 0; i < 8; i++)
    copy2 |= get(size - 1 - i, 8) << i
  for (let i = 8; i < 15; i++)
    copy2 |= get(8, size - 15 + i) << i

  return decodeFormatBits(copy2)
}

export function readVersionFromMatrix(modules: Uint8Array, size: number): number | null {
  const get = (x: number, y: number) => modules[y * size + x]! & 1

  let trBits = 0
  for (let i = 0; i < 18; i++) {
    const x = size - 11 + (i % 3)
    const y = Math.floor(i / 3)
    trBits |= get(x, y) << i
  }
  const decodedTr = decodeVersionBits(trBits)
  if (decodedTr !== null)
    return decodedTr

  let blBits = 0
  for (let i = 0; i < 18; i++) {
    const x = Math.floor(i / 3)
    const y = size - 11 + (i % 3)
    blBits |= get(x, y) << i
  }
  return decodeVersionBits(blBits)
}

export interface QrMatrixDecodeResult {
  version: number
  mask: number
  payload: Uint8Array
  correctedBytes: number
}

export function decodeQrMatrix(modules: Uint8Array, size: number): QrMatrixDecodeResult | null {
  if (modules.length !== size * size)
    return null
  const version = (size - 17) / 4
  const spec = getQrVersionSpec(version)
  if (!spec)
    return null

  const format = readFormatFromMatrix(modules, size)
  if (!format || format.eccFormatBits !== 1)
    return null

  const template = buildTemplate(version)
  const { blockDataLengths } = template
  const coords = template.dataCoords
  const maskBits = template.maskBits[format.mask]!
  const interleaved = new Uint8Array(spec.totalCodewords)
  const bitCapacity = spec.totalCodewords * 8

  for (let i = 0; i < bitCapacity; i++) {
    const bit = (modules[coords[i]!]! & 1) ^ maskBits[i]!
    if (bit)
      interleaved[i >>> 3] = interleaved[i >>> 3]! | (1 << (7 - (i & 7)))
  }

  const blocks = blockDataLengths.map(len => new Uint8Array(len + spec.eccPerBlock))
  const maxBlockData = Math.max(spec.group1Data, spec.group2Data)
  let inPos = 0
  for (let i = 0; i < maxBlockData; i++) {
    for (let b = 0; b < blockDataLengths.length; b++) {
      if (i < blockDataLengths[b]!)
        blocks[b]![i] = interleaved[inPos++]!
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (let b = 0; b < blockDataLengths.length; b++)
      blocks[b]![blockDataLengths[b]! + i] = interleaved[inPos++]!
  }

  const dataCodewords = new Uint8Array(spec.totalDataCodewords)
  let outOffset = 0
  let correctedBytes = 0

  for (let b = 0; b < blockDataLengths.length; b++) {
    const decodedBlock = rsDecode(blocks[b]!, spec.eccPerBlock)
    if (!decodedBlock)
      return null
    dataCodewords.set(decodedBlock.data, outOffset)
    outOffset += decodedBlock.data.length
    correctedBytes += decodedBlock.correctedErrors
  }

  const mode = (dataCodewords[0]! >>> 4) & 0x0F
  if (mode !== 0b0100)
    return null

  let byteCount: number
  let payloadStartNibbleByte: number
  if (version <= 9) {
    byteCount = ((dataCodewords[0]! & 0x0F) << 4) | ((dataCodewords[1]! >>> 4) & 0x0F)
    payloadStartNibbleByte = 1
  }
  else {
    byteCount = ((dataCodewords[0]! & 0x0F) << 12)
      | (dataCodewords[1]! << 4)
      | ((dataCodewords[2]! >>> 4) & 0x0F)
    payloadStartNibbleByte = 2
  }

  if (byteCount === 0 || byteCount > spec.maxBytePayload)
    return null

  const payload = new Uint8Array(byteCount)
  for (let i = 0; i < byteCount; i++) {
    const hi = (dataCodewords[payloadStartNibbleByte + i]! & 0x0F) << 4
    const lo = (dataCodewords[payloadStartNibbleByte + i + 1]! >>> 4) & 0x0F
    payload[i] = hi | lo
  }

  return {
    version,
    mask: format.mask,
    payload,
    correctedBytes,
  }
}

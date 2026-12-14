import { deflate, inflate } from 'pako'
import { crc16Ccitt, crc32, gfInv, gfMulAddSlice, gfScaleSlice } from './gf256'

export const DEFAULT_SYMBOL_SIZE = 800
export const MAX_SYMBOL_SIZE = 2400
export const PACKET_HEADER_BYTES = 18
export const PACKET_CRC_BYTES = 2
export const PACKET_OVERHEAD_BYTES = PACKET_HEADER_BYTES + PACKET_CRC_BYTES
export const BAND_WIDTH = 48

const MAGIC_PREFIX = 0xC4
const FLAG_COMPRESSED = 0x01
const REPAIR_ID_BASE = 0x10000000

export interface FountainPacket {
  sessionId: number
  totalBytes: number
  symbolCount: number
  symbolSize: number
  packetId: number
  compressed: boolean
  symbol: Uint8Array
}

export interface BandRow {
  start: number
  coeffs: Uint8Array
}

export interface PivotRow {
  start: number
  coeffs: Uint8Array
  payload: Uint8Array
}

export interface FountainSessionMeta {
  sessionId: number
  totalBytes: number
  symbolCount: number
  symbolSize: number
  compressed: boolean
}

function nextPrngUint32(state: { value: number }): number {
  let x = (state.value + 0x6D2B79F5) | 0
  state.value = x
  x = Math.imul(x ^ (x >>> 15), x | 1)
  x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
  return (x ^ (x >>> 14)) >>> 0
}

function xorWithPacketKeystream(bytes: Uint8Array, startOffset: number, packetId: number): void {
  const state = { value: (Math.imul(packetId ^ 0x5A3C96F1, 0x9E3779B9) ^ 0x85EBCA6B) | 0 }
  let i = startOffset
  while (i + 4 <= bytes.length) {
    const word = nextPrngUint32(state)
    bytes[i] = bytes[i]! ^ (word & 0xFF)
    bytes[i + 1] = bytes[i + 1]! ^ ((word >>> 8) & 0xFF)
    bytes[i + 2] = bytes[i + 2]! ^ ((word >>> 16) & 0xFF)
    bytes[i + 3] = bytes[i + 3]! ^ ((word >>> 24) & 0xFF)
    i += 4
  }
  if (i < bytes.length) {
    let word = nextPrngUint32(state)
    while (i < bytes.length) {
      bytes[i] = bytes[i]! ^ (word & 0xFF)
      word >>>= 8
      i++
    }
  }
}

export function deriveBandRow(symbolCount: number, packetId: number): BandRow {
  if (packetId < symbolCount) {
    return {
      start: packetId,
      coeffs: new Uint8Array([1]),
    }
  }

  const state = { value: (packetId ^ 0x9E3779B9) | 0 }
  const width = Math.min(symbolCount, BAND_WIDTH)
  let start = 0
  let end = symbolCount

  if (symbolCount > BAND_WIDTH) {
    const overhang = Math.min(Math.floor(BAND_WIDTH / 6), Math.floor((symbolCount - width) / 2))
    const span = symbolCount - width + 1 + overhang * 2
    const rawStart = (nextPrngUint32(state) % span) - overhang
    start = Math.max(0, rawStart)
    end = Math.min(symbolCount, rawStart + width)
  }

  const length = end - start
  const coeffs = new Uint8Array(length)
  for (let i = 0; i < length; i++)
    coeffs[i] = 1 + (nextPrngUint32(state) % 255)

  return { start, coeffs }
}

export function serializeFountainPacket(packet: FountainPacket): Uint8Array {
  const symbolSize = packet.symbolSize
  const totalLen = PACKET_OVERHEAD_BYTES + symbolSize
  const out = new Uint8Array(totalLen)
  const view = new DataView(out.buffer)

  out[0] = MAGIC_PREFIX | (packet.compressed ? FLAG_COMPRESSED : 0)
  view.setUint32(1, packet.sessionId >>> 0, false)
  view.setUint32(5, packet.totalBytes >>> 0, false)
  out[9] = (packet.symbolCount >>> 16) & 0xFF
  out[10] = (packet.symbolCount >>> 8) & 0xFF
  out[11] = packet.symbolCount & 0xFF
  view.setUint16(12, symbolSize & 0xFFFF, false)
  view.setUint32(14, packet.packetId >>> 0, false)

  out.set(packet.symbol.subarray(0, symbolSize), PACKET_HEADER_BYTES)

  const checksum = crc16Ccitt(out, 0, PACKET_HEADER_BYTES + symbolSize)
  view.setUint16(PACKET_HEADER_BYTES + symbolSize, checksum, false)

  xorWithPacketKeystream(out, PACKET_HEADER_BYTES, packet.packetId)
  return out
}

export function deserializeFountainPacket(wire: Uint8Array): FountainPacket | null {
  if (wire.length < PACKET_OVERHEAD_BYTES + 1)
    return null

  const headerByte = wire[0]!
  if ((headerByte & 0xFE) !== MAGIC_PREFIX)
    return null

  const raw = wire.slice()
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const sessionId = view.getUint32(1, false)
  const totalBytes = view.getUint32(5, false)
  const symbolCount = (raw[9]! << 16) | (raw[10]! << 8) | raw[11]!
  const symbolSize = view.getUint16(12, false)
  const packetId = view.getUint32(14, false)

  if (symbolCount === 0 || totalBytes === 0 || symbolSize === 0 || symbolSize > MAX_SYMBOL_SIZE)
    return null

  const expectedWireLen = PACKET_OVERHEAD_BYTES + symbolSize
  if (raw.length < expectedWireLen)
    return null

  xorWithPacketKeystream(raw, PACKET_HEADER_BYTES, packetId)

  const expectedCrc = view.getUint16(PACKET_HEADER_BYTES + symbolSize, false)
  const actualCrc = crc16Ccitt(raw, 0, PACKET_HEADER_BYTES + symbolSize)
  if (expectedCrc !== actualCrc)
    return null

  const maxBytes = symbolCount * symbolSize
  const minBytes = (symbolCount - 1) * symbolSize + 1
  if (totalBytes < minBytes || totalBytes > maxBytes)
    return null

  return {
    sessionId,
    totalBytes,
    symbolCount,
    symbolSize,
    packetId,
    compressed: (headerByte & FLAG_COMPRESSED) !== 0,
    symbol: raw.slice(PACKET_HEADER_BYTES, PACKET_HEADER_BYTES + symbolSize),
  }
}

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++)
    binary += String.fromCharCode(bytes[i]!)
  return btoa(binary)
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++)
    out[i] = binary.charCodeAt(i)
  return out
}

export function encodePacketForQr(packet: FountainPacket, prefix = ''): Uint8Array {
  const wire = serializeFountainPacket(packet)
  if (!prefix)
    return wire
  return TEXT_ENCODER.encode(prefix + bytesToBase64(wire))
}

export function decodePacketFromQrPayload(payload: Uint8Array): FountainPacket | null {
  const direct = deserializeFountainPacket(payload)
  if (direct)
    return direct

  if (payload.length > 10 && payload[0] === 0x68 && payload[1] === 0x74 && payload[2] === 0x74 && payload[3] === 0x70) {
    const hashIdx = payload.indexOf(0x23)
    if (hashIdx >= 0 && hashIdx + 1 < payload.length) {
      try {
        const b64 = TEXT_DECODER.decode(payload.subarray(hashIdx + 1))
        return deserializeFountainPacket(base64ToBytes(b64))
      }
      catch {
        return null
      }
    }
  }

  return null
}

export function computeSessionId(rawData: Uint8Array): number {
  return (crc32(rawData) ^ rawData.length) >>> 0
}

export interface FountainEncoderOptions {
  symbolSize?: number
  compress?: boolean
  random?: () => number
  systematicPass?: boolean
}

export interface FountainEncoder {
  readonly sessionId: number
  readonly totalBytes: number
  readonly rawBytes: number
  readonly symbolCount: number
  readonly symbolSize: number
  readonly compressed: boolean
  nextPacket: () => FountainPacket
  encodePacket: (packetId: number) => FountainPacket
}

function shuffledIndices(count: number, random: () => number): Uint32Array {
  const indices = new Uint32Array(count)
  for (let i = 0; i < count; i++)
    indices[i] = i
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const tmp = indices[i]!
    indices[i] = indices[j]!
    indices[j] = tmp
  }
  return indices
}

export function createFountainEncoder(rawData: Uint8Array, options: FountainEncoderOptions = {}): FountainEncoder {
  const {
    symbolSize: requestedSymbolSize = DEFAULT_SYMBOL_SIZE,
    compress = true,
    random = Math.random,
    systematicPass = true,
  } = options

  const symbolSize = Math.max(1, Math.min(MAX_SYMBOL_SIZE, Math.floor(requestedSymbolSize) || DEFAULT_SYMBOL_SIZE))
  const sessionId = computeSessionId(rawData)
  let payload = rawData
  let isCompressed = false

  if (compress && rawData.length > 32) {
    const deflated = deflate(rawData, { level: 6 })
    if (deflated.length < rawData.length) {
      payload = deflated
      isCompressed = true
    }
  }

  const totalBytes = payload.length
  const effectiveSymbolSize = Math.max(1, Math.min(symbolSize, totalBytes || 1))
  const symbolCount = Math.max(1, Math.ceil(totalBytes / effectiveSymbolSize))
  const symbols: Uint8Array[] = Array.from({ length: symbolCount }, (_, idx) => {
    const block = new Uint8Array(effectiveSymbolSize)
    const offset = idx * effectiveSymbolSize
    block.set(payload.subarray(offset, Math.min(totalBytes, offset + effectiveSymbolSize)))
    return block
  })

  const systematicOrder = systematicPass ? shuffledIndices(symbolCount, random) : new Uint32Array(0)
  let systematicCursor = 0
  let stepCounter = 0
  let repairSeed = (REPAIR_ID_BASE + Math.floor(random() * 0x6FFFFFFF)) >>> 0

  function encodePacket(packetId: number): FountainPacket {
    if (packetId < symbolCount) {
      return {
        sessionId,
        totalBytes,
        symbolCount,
        symbolSize: effectiveSymbolSize,
        packetId,
        compressed: isCompressed,
        symbol: symbols[packetId]!.slice(),
      }
    }

    const row = deriveBandRow(symbolCount, packetId)
    const symbol = new Uint8Array(effectiveSymbolSize)
    for (let i = 0; i < row.coeffs.length; i++)
      gfMulAddSlice(symbol, symbols[row.start + i]!, row.coeffs[i]!, effectiveSymbolSize)

    return {
      sessionId,
      totalBytes,
      symbolCount,
      symbolSize: effectiveSymbolSize,
      packetId,
      compressed: isCompressed,
      symbol,
    }
  }

  function nextPacket(): FountainPacket {
    stepCounter++
    const emitSystematic = systematicCursor < systematicOrder.length && (stepCounter % 5 !== 0)
    if (emitSystematic) {
      const id = systematicOrder[systematicCursor++]!
      return encodePacket(id)
    }

    if (symbolCount === 1)
      return encodePacket(0)

    const id = repairSeed
    repairSeed = (repairSeed + 1) >>> 0
    if (repairSeed < Math.max(symbolCount, REPAIR_ID_BASE))
      repairSeed = Math.max(symbolCount, REPAIR_ID_BASE)
    return encodePacket(id)
  }

  return {
    sessionId,
    totalBytes,
    rawBytes: rawData.length,
    symbolCount,
    symbolSize: effectiveSymbolSize,
    compressed: isCompressed,
    nextPacket,
    encodePacket,
  }
}

export interface AddPacketOutcome {
  accepted: boolean
  duplicate: boolean
  solved: boolean
  rank: number
  symbolCount: number
  receivedPackets: number
}

export interface FountainDecoder {
  readonly sessionId: number
  readonly totalBytes: number
  readonly symbolCount: number
  readonly symbolSize: number
  readonly compressed: boolean
  readonly rank: number
  readonly receivedPackets: number
  readonly isSolved: boolean
  addPacket: (packet: FountainPacket) => AddPacketOutcome
  getPivotStatus: () => Uint8Array
  reconstruct: () => Uint8Array | null
}

export function createFountainDecoder(initialMeta: FountainSessionMeta): FountainDecoder {
  const { sessionId, totalBytes, symbolCount, symbolSize, compressed } = initialMeta
  const pivots: Array<PivotRow | undefined> = Array.from({ length: symbolCount })
  const seenPacketIds = new Set<number>()
  let rank = 0
  let receivedPackets = 0

  function insertRow(startCol: number, initialCoeffs: Uint8Array, initialPayload: Uint8Array): boolean {
    let start = startCol
    let coeffs = initialCoeffs
    const payload = initialPayload

    while (coeffs.length > 0) {
      let leading = 0
      while (leading < coeffs.length && coeffs[leading] === 0)
        leading++
      if (leading === coeffs.length)
        return false
      if (leading > 0) {
        start += leading
        coeffs = coeffs.subarray(leading)
      }

      const existing = pivots[start]
      if (!existing) {
        const inv = gfInv(coeffs[0]!)
        const normalizedCoeffs = coeffs.slice()
        gfScaleSlice(normalizedCoeffs, inv)
        gfScaleSlice(payload, inv)
        pivots[start] = {
          start,
          coeffs: normalizedCoeffs,
          payload,
        }
        rank++
        return true
      }

      const factor = coeffs[0]!
      const combinedLen = Math.max(coeffs.length, existing.coeffs.length)
      const nextCoeffs = new Uint8Array(combinedLen)
      nextCoeffs.set(coeffs, 0)
      gfMulAddSlice(nextCoeffs, existing.coeffs, factor, existing.coeffs.length)
      gfMulAddSlice(payload, existing.payload, factor, symbolSize)
      coeffs = nextCoeffs
    }

    return false
  }

  function addPacket(packet: FountainPacket): AddPacketOutcome {
    if (
      packet.sessionId !== sessionId
      || packet.symbolCount !== symbolCount
      || packet.totalBytes !== totalBytes
      || packet.symbolSize !== symbolSize
    ) {
      throw new Error('Fountain packet metadata mismatch')
    }

    if (rank === symbolCount) {
      return {
        accepted: false,
        duplicate: true,
        solved: true,
        rank,
        symbolCount,
        receivedPackets,
      }
    }

    if (seenPacketIds.has(packet.packetId)) {
      return {
        accepted: false,
        duplicate: true,
        solved: false,
        rank,
        symbolCount,
        receivedPackets,
      }
    }

    seenPacketIds.add(packet.packetId)
    receivedPackets++

    const row = deriveBandRow(symbolCount, packet.packetId)
    const accepted = insertRow(row.start, row.coeffs, packet.symbol.slice())

    return {
      accepted,
      duplicate: false,
      solved: rank === symbolCount,
      rank,
      symbolCount,
      receivedPackets,
    }
  }

  function getPivotStatus(): Uint8Array {
    const mask = new Uint8Array(symbolCount)
    for (let i = 0; i < symbolCount; i++) {
      const p = pivots[i]
      if (!p)
        mask[i] = 0
      else if (p.coeffs.length === 1)
        mask[i] = 1
      else
        mask[i] = 2
    }
    return mask
  }

  function reconstruct(): Uint8Array | null {
    if (rank !== symbolCount)
      return null

    const solved: Uint8Array[] = Array.from({ length: symbolCount })
    for (let col = symbolCount - 1; col >= 0; col--) {
      const pivot = pivots[col]
      if (!pivot)
        return null
      const symbol = pivot.payload.slice()
      for (let j = 1; j < pivot.coeffs.length; j++) {
        const coeff = pivot.coeffs[j]!
        if (coeff !== 0)
          gfMulAddSlice(symbol, solved[col + j]!, coeff, symbolSize)
      }
      solved[col] = symbol
    }

    const assembled = new Uint8Array(totalBytes)
    for (let i = 0; i < symbolCount; i++) {
      const offset = i * symbolSize
      const copyLen = Math.min(symbolSize, totalBytes - offset)
      assembled.set(solved[i]!.subarray(0, copyLen), offset)
    }

    const raw = compressed ? inflate(assembled) : assembled
    if (computeSessionId(raw) !== sessionId)
      return null

    return raw
  }

  return {
    sessionId,
    totalBytes,
    symbolCount,
    symbolSize,
    compressed,
    get rank() {
      return rank
    },
    get receivedPackets() {
      return receivedPackets
    },
    get isSolved() {
      return rank === symbolCount
    },
    addPacket,
    getPivotStatus,
    reconstruct,
  }
}

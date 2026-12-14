const GF_PRIMITIVE_POLYNOMIAL = 0x11D

export const GF_EXP = new Uint8Array(512)
export const GF_LOG = new Uint8Array(256)
export const GF_MUL_TABLE: Uint8Array[] = Array.from({ length: 256 }, () => new Uint8Array(256))

function initializeGaloisTables(): void {
  let value = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = value
    GF_LOG[value] = i
    value <<= 1
    if (value & 0x100)
      value ^= GF_PRIMITIVE_POLYNOMIAL
  }
  for (let i = 255; i < 512; i++)
    GF_EXP[i] = GF_EXP[i - 255]!

  for (let a = 1; a < 256; a++) {
    const row = GF_MUL_TABLE[a]!
    const logA = GF_LOG[a]!
    for (let b = 1; b < 256; b++)
      row[b] = GF_EXP[logA + GF_LOG[b]!]!
  }
}

initializeGaloisTables()

export function gfMul(a: number, b: number): number {
  return GF_MUL_TABLE[a]![b]!
}

export function gfDiv(a: number, b: number): number {
  if (b === 0)
    throw new RangeError('Division by zero in GF(256)')
  if (a === 0)
    return 0
  return GF_EXP[GF_LOG[a]! + 255 - GF_LOG[b]!]!
}

export function gfInv(a: number): number {
  if (a === 0)
    throw new RangeError('Zero has no multiplicative inverse in GF(256)')
  return GF_EXP[255 - GF_LOG[a]!]!
}

export function gfPow(a: number, exponent: number): number {
  if (exponent === 0)
    return 1
  if (a === 0)
    return 0
  const reduced = ((GF_LOG[a]! * exponent) % 255 + 255) % 255
  return GF_EXP[reduced]!
}

export function gfMulAddSlice(
  destination: Uint8Array,
  source: Uint8Array,
  factor: number,
  length = destination.length,
): void {
  if (factor === 0)
    return
  if (factor === 1) {
    for (let i = 0; i < length; i++)
      destination[i] = destination[i]! ^ source[i]!
    return
  }
  const mulRow = GF_MUL_TABLE[factor]!
  for (let i = 0; i < length; i++)
    destination[i] = destination[i]! ^ mulRow[source[i]!]!
}

export function gfScaleSlice(target: Uint8Array, factor: number, length = target.length): void {
  if (factor === 1)
    return
  if (factor === 0) {
    target.fill(0, 0, length)
    return
  }
  const mulRow = GF_MUL_TABLE[factor]!
  for (let i = 0; i < length; i++)
    target[i] = mulRow[target[i]!]!
}

const CRC32_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let bit = 0; bit < 8; bit++)
    c = (c & 1) ? ((c >>> 1) ^ 0xEDB88320) : (c >>> 1)
  CRC32_TABLE[i] = c >>> 0
}

export function crc32(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0xFFFFFFFF
  for (let i = start; i < end; i++)
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ data[i]!) & 0xFF]!
  return (crc ^ 0xFFFFFFFF) >>> 0
}

export function crc16Ccitt(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0xFFFF
  for (let i = start; i < end; i++) {
    crc ^= data[i]! << 8
    for (let bit = 0; bit < 8; bit++)
      crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF) : ((crc << 1) & 0xFFFF)
  }
  return crc
}

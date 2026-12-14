import { GF_EXP, GF_MUL_TABLE, gfDiv, gfInv, gfMul } from './gf256'

const generatorCache = new Map<number, Uint8Array>()

function polyMul(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length + b.length - 1)
  for (let i = 0; i < a.length; i++) {
    const mulRow = GF_MUL_TABLE[a[i]!]!
    for (let j = 0; j < b.length; j++)
      result[i + j] = result[i + j]! ^ mulRow[b[j]!]!
  }
  return result
}

function getGeneratorPolynomial(parityBytes: number): Uint8Array {
  const cached = generatorCache.get(parityBytes)
  if (cached)
    return cached

  let generator: Uint8Array = new Uint8Array([1])
  for (let i = 0; i < parityBytes; i++)
    generator = polyMul(generator, new Uint8Array([1, GF_EXP[i]!]))

  generatorCache.set(parityBytes, generator)
  return generator
}

export function rsEncode(data: Uint8Array, parityBytes: number): Uint8Array {
  const totalLength = data.length + parityBytes
  if (totalLength > 255)
    throw new RangeError(`RS codeword length ${totalLength} exceeds GF(256) limit 255`)

  const generator = getGeneratorPolynomial(parityBytes)
  const codeword = new Uint8Array(totalLength)
  codeword.set(data, 0)

  const remainder = new Uint8Array(parityBytes)
  for (let i = 0; i < data.length; i++) {
    const feedback = data[i]! ^ remainder[0]!
    for (let j = 0; j < parityBytes - 1; j++)
      remainder[j] = remainder[j + 1]!
    remainder[parityBytes - 1] = 0

    if (feedback !== 0) {
      const mulRow = GF_MUL_TABLE[feedback]!
      for (let j = 0; j < parityBytes; j++)
        remainder[j] = remainder[j]! ^ mulRow[generator[j + 1]!]!
    }
  }

  codeword.set(remainder, data.length)
  return codeword
}

function computeSyndromes(codeword: Uint8Array, parityBytes: number): Uint8Array | null {
  const syndromes = new Uint8Array(parityBytes)
  let hasError = false
  const n = codeword.length

  for (let j = 0; j < parityBytes; j++) {
    const root = GF_EXP[j]!
    const mulRow = GF_MUL_TABLE[root]!
    let acc = 0
    for (let i = 0; i < n; i++)
      acc = mulRow[acc]! ^ codeword[i]!
    syndromes[j] = acc
    if (acc !== 0)
      hasError = true
  }

  return hasError ? syndromes : null
}

function findErrorLocator(syndromes: Uint8Array): Uint8Array | null {
  const parityBytes = syndromes.length
  let locator = new Uint8Array([1])
  let previous = new Uint8Array([1])
  let errorCount = 0
  let stepSinceUpdate = 1
  let previousDiscrepancy = 1

  for (let n = 0; n < parityBytes; n++) {
    let discrepancy = syndromes[n]!
    for (let i = 1; i <= errorCount; i++)
      discrepancy ^= gfMul(locator[i]!, syndromes[n - i]!)

    if (discrepancy === 0) {
      stepSinceUpdate++
      continue
    }

    const saved = locator
    const scale = gfDiv(discrepancy, previousDiscrepancy)
    const nextLength = Math.max(locator.length, previous.length + stepSinceUpdate)
    const updated = new Uint8Array(nextLength)
    updated.set(locator)
    for (let i = 0; i < previous.length; i++)
      updated[i + stepSinceUpdate] = updated[i + stepSinceUpdate]! ^ gfMul(scale, previous[i]!)

    locator = updated
    if (2 * errorCount <= n) {
      errorCount = n + 1 - errorCount
      previous = saved
      previousDiscrepancy = discrepancy
      stepSinceUpdate = 1
    }
    else {
      stepSinceUpdate++
    }
  }

  const maxErrors = parityBytes >> 1
  if (errorCount === 0 || errorCount > maxErrors)
    return null

  return locator.subarray(0, errorCount + 1)
}

function evaluatePolynomial(poly: Uint8Array, x: number): number {
  let acc = 0
  for (let i = poly.length - 1; i >= 0; i--)
    acc = gfMul(acc, x) ^ poly[i]!
  return acc
}

function findErrorPositions(locator: Uint8Array, codewordLength: number): number[] | null {
  const degree = locator.length - 1
  const positions: number[] = []

  for (let i = 0; i < codewordLength; i++) {
    const power = codewordLength - 1 - i
    const xInv = GF_EXP[(255 - (power % 255)) % 255]!
    if (evaluatePolynomial(locator, xInv) === 0)
      positions.push(i)
  }

  if (positions.length !== degree)
    return null

  return positions
}

function computeErrorEvaluator(syndromes: Uint8Array, locator: Uint8Array): Uint8Array {
  const parityBytes = syndromes.length
  const evaluator = new Uint8Array(parityBytes)
  for (let i = 0; i < parityBytes; i++) {
    let acc = 0
    for (let j = 0; j < locator.length && j <= i; j++)
      acc ^= gfMul(locator[j]!, syndromes[i - j]!)
    evaluator[i] = acc
  }
  return evaluator
}

function formalDerivative(locator: Uint8Array): Uint8Array {
  const derivative = new Uint8Array(Math.max(1, locator.length - 1))
  for (let i = 1; i < locator.length; i += 2)
    derivative[i - 1] = locator[i]!
  return derivative
}

export interface RsDecodeResult {
  data: Uint8Array
  correctedErrors: number
}

export function rsDecode(codeword: Uint8Array, parityBytes: number): RsDecodeResult | null {
  const dataLength = codeword.length - parityBytes
  if (dataLength <= 0 || codeword.length > 255)
    return null

  const syndromes = computeSyndromes(codeword, parityBytes)
  if (!syndromes) {
    return {
      data: codeword.slice(0, dataLength),
      correctedErrors: 0,
    }
  }

  const locator = findErrorLocator(syndromes)
  if (!locator)
    return null

  const positions = findErrorPositions(locator, codeword.length)
  if (!positions)
    return null

  const evaluator = computeErrorEvaluator(syndromes, locator)
  const derivative = formalDerivative(locator)
  const corrected = codeword.slice()

  for (const pos of positions) {
    const power = codeword.length - 1 - pos
    const x = GF_EXP[power % 255]!
    const xInv = GF_EXP[(255 - (power % 255)) % 255]!
    const denom = evaluatePolynomial(derivative, xInv)
    if (denom === 0)
      return null
    const num = evaluatePolynomial(evaluator, xInv)
    const magnitude = gfMul(x, gfMul(num, gfInv(denom)))
    corrected[pos] = corrected[pos]! ^ magnitude
  }

  if (computeSyndromes(corrected, parityBytes) !== null)
    return null

  return {
    data: corrected.subarray(0, dataLength),
    correctedErrors: positions.length,
  }
}

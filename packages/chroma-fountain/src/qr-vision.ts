import type { EncodedQrMatrix } from './qr-codec'
import { decodeQrMatrix, decodeVersionBits, getQrVersionSpec } from './qr-codec'

export interface Point2D {
  x: number
  y: number
}

export interface QrTrackerState {
  finders: [Point2D, Point2D, Point2D]
  moduleSize: number
  version: number
  invert: boolean
}

export interface DecodedQrFrameResult {
  detected: boolean
  version?: number
  mask?: number
  payload?: Uint8Array
  correctedBytes: number
  corners?: [Point2D, Point2D, Point2D, Point2D]
  trackerState?: QrTrackerState
}

export interface RenderedQrBuffer {
  width: number
  height: number
  rgba: Uint8ClampedArray
  version: number
  size: number
  quietZone: number
}

export const DEFAULT_QUIET_ZONE = 4

export function renderQrToRgba(
  encoded: EncodedQrMatrix,
  quietZone = DEFAULT_QUIET_ZONE,
  cellPx = 1,
): RenderedQrBuffer {
  const totalSide = encoded.size + quietZone * 2
  const width = totalSide * cellPx
  const height = width
  const rgba = new Uint8ClampedArray(width * height * 4)
  rgba.fill(255)

  const { size, modules } = encoded
  if (cellPx === 1) {
    for (let y = 0; y < size; y++) {
      const modRow = y * size
      const imgRow = (y + quietZone) * width + quietZone
      for (let x = 0; x < size; x++) {
        if (modules[modRow + x] === 1) {
          const offset = (imgRow + x) * 4
          rgba[offset] = 0
          rgba[offset + 1] = 0
          rgba[offset + 2] = 0
        }
      }
    }
  }
  else {
    for (let y = 0; y < size; y++) {
      const modRow = y * size
      const py0 = (y + quietZone) * cellPx
      for (let x = 0; x < size; x++) {
        if (modules[modRow + x] !== 1)
          continue
        const px0 = (x + quietZone) * cellPx
        for (let dy = 0; dy < cellPx; dy++) {
          let offset = ((py0 + dy) * width + px0) * 4
          for (let dx = 0; dx < cellPx; dx++) {
            rgba[offset] = 0
            rgba[offset + 1] = 0
            rgba[offset + 2] = 0
            offset += 4
          }
        }
      }
    }
  }

  return {
    width,
    height,
    rgba,
    version: encoded.version,
    size,
    quietZone,
  }
}

interface LuminanceMap {
  width: number
  height: number
  offsetX: number
  offsetY: number
  luma: Uint8Array
  blockCols: number
  blockRows: number
  blockW: number
  blockH: number
  thresholds: Uint8Array
  invert: boolean
}

function buildLuminanceRegion(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  blockCols: number,
  blockRows: number,
  invert = false,
): LuminanceMap {
  const x0 = Math.max(0, Math.floor(minX))
  const y0 = Math.max(0, Math.floor(minY))
  const x1 = Math.min(imageWidth, Math.ceil(maxX))
  const y1 = Math.min(imageHeight, Math.ceil(maxY))
  const width = Math.max(1, x1 - x0)
  const height = Math.max(1, y1 - y0)
  const luma = new Uint8Array(width * height)

  const bCols = Math.max(1, Math.min(blockCols, width))
  const bRows = Math.max(1, Math.min(blockRows, height))
  const blockW = Math.max(1, Math.ceil(width / bCols))
  const blockH = Math.max(1, Math.ceil(height / bRows))
  const minBlock = new Uint8Array(bCols * bRows).fill(255)
  const maxBlock = new Uint8Array(bCols * bRows).fill(0)

  for (let y = 0; y < height; y++) {
    const by = Math.min(bRows - 1, Math.floor(y / blockH))
    const rowOffset = y * width
    let rgbaOffset = ((y0 + y) * imageWidth + x0) * 4
    const sampleY = (y & 1) === 0 || height < 64
    for (let x = 0; x < width; x++) {
      const yVal = (rgba[rgbaOffset]! + (rgba[rgbaOffset + 1]! << 1) + rgba[rgbaOffset + 2]!) >>> 2
      luma[rowOffset + x] = yVal
      if (sampleY && ((x & 1) === 0 || width < 64)) {
        const bx = Math.min(bCols - 1, Math.floor(x / blockW))
        const bIdx = by * bCols + bx
        if (yVal < minBlock[bIdx]!)
          minBlock[bIdx] = yVal
        if (yVal > maxBlock[bIdx]!)
          maxBlock[bIdx] = yVal
      }
      rgbaOffset += 4
    }
  }

  const thresholds = new Uint8Array(bCols * bRows)
  for (let by = 0; by < bRows; by++) {
    for (let bx = 0; bx < bCols; bx++) {
      const idx = by * bCols + bx
      let lo = minBlock[idx]!
      let hi = maxBlock[idx]!
      if (hi - lo < 28) {
        for (let dy = -1; dy <= 1; dy++) {
          const ny = by + dy
          if (ny < 0 || ny >= bRows)
            continue
          for (let dx = -1; dx <= 1; dx++) {
            const nx = bx + dx
            if (nx < 0 || nx >= bCols)
              continue
            const nIdx = ny * bCols + nx
            if (minBlock[nIdx]! < lo)
              lo = minBlock[nIdx]!
            if (maxBlock[nIdx]! > hi)
              hi = maxBlock[nIdx]!
          }
        }
      }
      thresholds[idx] = (lo + hi) >>> 1
    }
  }

  return {
    width,
    height,
    offsetX: x0,
    offsetY: y0,
    luma,
    blockCols: bCols,
    blockRows: bRows,
    blockW,
    blockH,
    thresholds,
    invert,
  }
}

function isDarkLocal(map: LuminanceMap, lx: number, ly: number): boolean {
  if (lx < 0 || lx >= map.width || ly < 0 || ly >= map.height)
    return false
  const bx = Math.min(map.blockCols - 1, Math.floor(lx / map.blockW))
  const by = Math.min(map.blockRows - 1, Math.floor(ly / map.blockH))
  const luma = map.luma[ly * map.width + lx]!
  const threshold = map.thresholds[by * map.blockCols + bx]!
  return map.invert ? luma > threshold : luma < threshold
}

function sampleInterpolatedLuma(map: LuminanceMap, imgX: number, imgY: number): number {
  const lx = imgX - map.offsetX
  const ly = imgY - map.offsetY
  const x0 = Math.max(0, Math.min(map.width - 1, Math.floor(lx)))
  const y0 = Math.max(0, Math.min(map.height - 1, Math.floor(ly)))
  const x1 = Math.min(map.width - 1, x0 + 1)
  const y1 = Math.min(map.height - 1, y0 + 1)
  const fx = Math.max(0, Math.min(1, lx - x0))
  const fy = Math.max(0, Math.min(1, ly - y0))
  const row0 = y0 * map.width
  const row1 = y1 * map.width
  const v00 = map.luma[row0 + x0]!
  const v10 = map.luma[row0 + x1]!
  const v01 = map.luma[row1 + x0]!
  const v11 = map.luma[row1 + x1]!
  const top = v00 + (v10 - v00) * fx
  const bot = v01 + (v11 - v01) * fx
  return top + (bot - top) * fy
}

function sampleInterpolatedThreshold(map: LuminanceMap, imgX: number, imgY: number): number {
  if (map.blockCols === 1 && map.blockRows === 1)
    return map.thresholds[0]!
  const lx = imgX - map.offsetX
  const ly = imgY - map.offsetY
  const gx = lx / map.blockW - 0.5
  const gy = ly / map.blockH - 0.5
  const bx0 = Math.max(0, Math.min(map.blockCols - 1, Math.floor(gx)))
  const by0 = Math.max(0, Math.min(map.blockRows - 1, Math.floor(gy)))
  const bx1 = Math.min(map.blockCols - 1, bx0 + 1)
  const by1 = Math.min(map.blockRows - 1, by0 + 1)
  const fx = Math.max(0, Math.min(1, gx - bx0))
  const fy = Math.max(0, Math.min(1, gy - by0))
  const t00 = map.thresholds[by0 * map.blockCols + bx0]!
  const t10 = map.thresholds[by0 * map.blockCols + bx1]!
  const t01 = map.thresholds[by1 * map.blockCols + bx0]!
  const t11 = map.thresholds[by1 * map.blockCols + bx1]!
  const top = t00 + (t10 - t00) * fx
  const bot = t01 + (t11 - t01) * fx
  return top + (bot - top) * fy
}

function matchesFinderRatio(counts: readonly [number, number, number, number, number]): boolean {
  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (total < 7)
    return false
  const moduleSize = total / 7
  const tolerance = moduleSize * 0.65
  return Math.abs(counts[0] - moduleSize) < tolerance
    && Math.abs(counts[1] - moduleSize) < tolerance
    && Math.abs(counts[2] - 3 * moduleSize) < tolerance * 2.4
    && Math.abs(counts[3] - moduleSize) < tolerance
    && Math.abs(counts[4] - moduleSize) < tolerance
}

function crossCheckAxis(
  map: LuminanceMap,
  startX: number,
  startY: number,
  dx: number,
  dy: number,
  maxCoreCount: number,
  expectedTotal: number,
): { center: number, total: number } | null {
  const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  let x = startX
  let y = startY

  while (x >= 0 && x < map.width && y >= 0 && y < map.height && isDarkLocal(map, x, y)) {
    counts[2]++
    x -= dx
    y -= dy
  }
  if (counts[2] === 0 || counts[2] > maxCoreCount)
    return null

  while (x >= 0 && x < map.width && y >= 0 && y < map.height && !isDarkLocal(map, x, y) && counts[1] <= maxCoreCount) {
    counts[1]++
    x -= dx
    y -= dy
  }
  if (counts[1] === 0 || counts[1] > maxCoreCount)
    return null

  while (x >= 0 && x < map.width && y >= 0 && y < map.height && isDarkLocal(map, x, y) && counts[0] <= maxCoreCount) {
    counts[0]++
    x -= dx
    y -= dy
  }
  if (counts[0] === 0 || counts[0] > maxCoreCount)
    return null

  x = startX + dx
  y = startY + dy
  while (x >= 0 && x < map.width && y >= 0 && y < map.height && isDarkLocal(map, x, y)) {
    counts[2]++
    x += dx
    y += dy
  }
  if (counts[2] > maxCoreCount * 2)
    return null

  while (x >= 0 && x < map.width && y >= 0 && y < map.height && !isDarkLocal(map, x, y) && counts[3] <= maxCoreCount) {
    counts[3]++
    x += dx
    y += dy
  }
  if (counts[3] === 0 || counts[3] > maxCoreCount)
    return null

  while (x >= 0 && x < map.width && y >= 0 && y < map.height && isDarkLocal(map, x, y) && counts[4] <= maxCoreCount) {
    counts[4]++
    x += dx
    y += dy
  }
  if (counts[4] === 0 || counts[4] > maxCoreCount)
    return null

  const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
  if (Math.abs(total - expectedTotal) > expectedTotal * 0.45)
    return null
  if (!matchesFinderRatio(counts))
    return null

  const endCoord = dx !== 0 ? x : y
  const center = endCoord - counts[4] - counts[3] - counts[2] * 0.5
  return { center, total }
}

interface FinderCandidate {
  x: number
  y: number
  moduleSize: number
  count: number
}

function addCandidate(candidates: FinderCandidate[], x: number, y: number, moduleSize: number): void {
  for (const item of candidates) {
    const dist = Math.hypot(item.x - x, item.y - y)
    const sizeDiff = Math.abs(item.moduleSize - moduleSize)
    if (dist < Math.max(6, item.moduleSize * 3.2) && sizeDiff <= Math.max(2, item.moduleSize * 0.6)) {
      const totalCount = item.count + 1
      item.x = (item.x * item.count + x) / totalCount
      item.y = (item.y * item.count + y) / totalCount
      item.moduleSize = (item.moduleSize * item.count + moduleSize) / totalCount
      item.count = totalCount
      return
    }
  }
  candidates.push({ x, y, moduleSize, count: 1 })
}

function scanFinderRegion(map: LuminanceMap, rowStep: number): FinderCandidate[] {
  const candidates: FinderCandidate[] = []

  for (let y = 0; y < map.height; y += rowStep) {
    const counts: [number, number, number, number, number] = [0, 0, 0, 0, 0]
    let state = 0

    for (let x = 0; x < map.width; x++) {
      if (isDarkLocal(map, x, y)) {
        if ((state & 1) === 1)
          state++
        counts[state] = counts[state]! + 1
      }
      else if ((state & 1) === 0) {
        if (state === 4) {
          if (matchesFinderRatio(counts)) {
            const total = counts[0] + counts[1] + counts[2] + counts[3] + counts[4]
            const cx = Math.floor(x - counts[4] - counts[3] - counts[2] * 0.5)
            const maxCore = Math.max(3, Math.ceil(counts[2] * 1.6))
            const vertical = crossCheckAxis(map, cx, y, 0, 1, maxCore, total)
            if (vertical) {
              const cy = Math.floor(vertical.center)
              const horizontal = crossCheckAxis(map, cx, cy, 1, 0, maxCore, vertical.total)
              if (horizontal) {
                const refinedX = Math.floor(horizontal.center)
                const diagonal = crossCheckAxis(map, refinedX, cy, 1, 1, maxCore, horizontal.total * 1.414)
                if (diagonal) {
                  const mod = (horizontal.total + vertical.total) / 14
                  addCandidate(candidates, horizontal.center, vertical.center, mod)
                }
              }
            }
          }
          counts[0] = counts[2]
          counts[1] = counts[3]
          counts[2] = counts[4]
          counts[3] = 1
          counts[4] = 0
          state = 3
        }
        else {
          state++
          counts[state] = counts[state]! + 1
        }
      }
      else {
        counts[state] = counts[state]! + 1
      }
    }
  }

  return candidates
}

function refineFinderCenter(map: LuminanceMap, candidate: FinderCandidate): Point2D {
  const cx = Math.round(candidate.x)
  const cy = Math.round(candidate.y)
  const radius = Math.max(2, Math.round(candidate.moduleSize * 2.2))
  let sumX = 0
  let sumY = 0
  let count = 0

  for (let y = Math.max(0, cy - radius); y <= Math.min(map.height - 1, cy + radius); y++) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(map.width - 1, cx + radius); x++) {
      if (isDarkLocal(map, x, y)) {
        const dist = Math.hypot(x - candidate.x, y - candidate.y)
        if (dist <= candidate.moduleSize * 1.85) {
          sumX += x + 0.5
          sumY += y + 0.5
          count++
        }
      }
    }
  }

  if (count < 4)
    return { x: candidate.x + map.offsetX, y: candidate.y + map.offsetY }

  return { x: sumX / count + map.offsetX, y: sumY / count + map.offsetY }
}

function orderThreeFinders(a: Point2D, b: Point2D, c: Point2D): [Point2D, Point2D, Point2D] {
  const dab = Math.hypot(a.x - b.x, a.y - b.y)
  const dbc = Math.hypot(b.x - c.x, b.y - c.y)
  const dca = Math.hypot(c.x - a.x, c.y - a.y)

  let tl: Point2D
  let p1: Point2D
  let p2: Point2D
  if (dbc >= dab && dbc >= dca) {
    tl = a
    p1 = b
    p2 = c
  }
  else if (dca >= dab && dca >= dbc) {
    tl = b
    p1 = a
    p2 = c
  }
  else {
    tl = c
    p1 = a
    p2 = b
  }

  const cross = (p1.x - tl.x) * (p2.y - tl.y) - (p1.y - tl.y) * (p2.x - tl.x)
  if (cross > 0)
    return [tl, p1, p2]
  return [tl, p2, p1]
}

function selectThreeFinders(
  map: LuminanceMap,
  candidates: FinderCandidate[],
): { finders: [Point2D, Point2D, Point2D], moduleSize: number } | null {
  if (candidates.length < 3)
    return null

  const sorted = [...candidates].sort((a, b) => b.count - a.count).slice(0, 12)
  let bestScore = -1
  let bestTriplet: [FinderCandidate, FinderCandidate, FinderCandidate] | null = null

  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      for (let k = j + 1; k < sorted.length; k++) {
        const c0 = sorted[i]!
        const c1 = sorted[j]!
        const c2 = sorted[k]!
        const minS = Math.min(c0.moduleSize, c1.moduleSize, c2.moduleSize)
        const maxS = Math.max(c0.moduleSize, c1.moduleSize, c2.moduleSize)
        if (maxS > minS * 1.9)
          continue

        const [tl, tr, bl] = orderThreeFinders(c0, c1, c2)
        const dTop = Math.hypot(tr.x - tl.x, tr.y - tl.y)
        const dLeft = Math.hypot(bl.x - tl.x, bl.y - tl.y)
        if (dTop < minS * 12 || dLeft < minS * 12)
          continue

        const sideRatio = Math.min(dTop, dLeft) / Math.max(dTop, dLeft)
        if (sideRatio < 0.55)
          continue

        const dot = ((tr.x - tl.x) * (bl.x - tl.x) + (tr.y - tl.y) * (bl.y - tl.y)) / (dTop * dLeft)
        if (Math.abs(dot) > 0.52)
          continue

        const avgMod = (c0.moduleSize + c1.moduleSize + c2.moduleSize) / 3
        const estDim = (dTop + dLeft) / (2 * avgMod) + 7
        if (estDim < 18 || estDim > 195)
          continue

        const sizeConsistency = minS / maxS
        const rightAngleScore = 1 - Math.abs(dot)
        const weight = c0.count + c1.count + c2.count
        const score = weight * sideRatio * rightAngleScore * sizeConsistency * (dTop + dLeft)
        if (score > bestScore) {
          bestScore = score
          bestTriplet = [c0, c1, c2]
        }
      }
    }
  }

  if (!bestTriplet)
    return null

  const [c0, c1, c2] = bestTriplet
  const r0 = refineFinderCenter(map, c0)
  const r1 = refineFinderCenter(map, c1)
  const r2 = refineFinderCenter(map, c2)
  const finders = orderThreeFinders(r0, r1, r2)
  const moduleSize = (c0.moduleSize + c1.moduleSize + c2.moduleSize) / 3
  return { finders, moduleSize }
}

function trackThreeFinders(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  previous: QrTrackerState,
): { finders: [Point2D, Point2D, Point2D], moduleSize: number } | null {
  const radius = Math.max(18, previous.moduleSize * 6.5)
  const found: Point2D[] = []
  let sizeSum = 0

  for (const prevPt of previous.finders) {
    const roiMap = buildLuminanceRegion(
      rgba,
      width,
      height,
      prevPt.x - radius,
      prevPt.x + radius,
      prevPt.y - radius,
      prevPt.y + radius,
      2,
      2,
      previous.invert,
    )
    const candidates = scanFinderRegion(roiMap, 1)
    if (candidates.length === 0)
      return null

    let best: FinderCandidate | null = null
    let bestDist = Infinity
    for (const c of candidates) {
      const gx = c.x + roiMap.offsetX
      const gy = c.y + roiMap.offsetY
      const dist = Math.hypot(gx - prevPt.x, gy - prevPt.y)
      if (dist < bestDist && Math.abs(c.moduleSize - previous.moduleSize) <= previous.moduleSize * 0.55) {
        bestDist = dist
        best = c
      }
    }
    if (!best)
      return null

    found.push(refineFinderCenter(roiMap, best))
    sizeSum += best.moduleSize
  }

  return {
    finders: [found[0]!, found[1]!, found[2]!],
    moduleSize: sizeSum / 3,
  }
}

function computeUnitToQuadHomography(corners: readonly [Point2D, Point2D, Point2D, Point2D]): Float64Array | null {
  const [p0, p1, p2, p3] = corners
  const x0 = p0.x
  const y0 = p0.y
  const x1 = p1.x
  const y1 = p1.y
  const x2 = p2.x
  const y2 = p2.y
  const x3 = p3.x
  const y3 = p3.y

  const dx1 = x1 - x2
  const dx2 = x3 - x2
  const dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2
  const dy2 = y3 - y2
  const dy3 = y0 - y1 + y2 - y3

  const denom = dx1 * dy2 - dx2 * dy1
  if (Math.abs(denom) < 1e-6)
    return null

  const g = (dx3 * dy2 - dx2 * dy3) / denom
  const h = (dx1 * dy3 - dx3 * dy1) / denom
  const a = x1 - x0 + g * x1
  const b = x3 - x0 + h * x3
  const c = x0
  const d = y1 - y0 + g * y1
  const e = y3 - y0 + h * y3
  const f = y0

  return new Float64Array([a, b, c, d, e, f, g, h, 1])
}

function invertMatrix3x3(m: Float64Array): Float64Array | null {
  const a = m[0]!
  const b = m[1]!
  const c = m[2]!
  const d = m[3]!
  const e = m[4]!
  const f = m[5]!
  const g = m[6]!
  const h = m[7]!
  const i = m[8]!

  const c00 = e * i - f * h
  const c01 = -(d * i - f * g)
  const c02 = d * h - e * g
  const det = a * c00 + b * c01 + c * c02
  if (Math.abs(det) < 1e-9)
    return null

  const invDet = 1 / det
  return new Float64Array([
    c00 * invDet,
    -(b * i - c * h) * invDet,
    (b * f - c * e) * invDet,
    c01 * invDet,
    (a * i - c * g) * invDet,
    -(a * f - c * d) * invDet,
    c02 * invDet,
    -(a * h - b * g) * invDet,
    (a * e - b * d) * invDet,
  ])
}

function multiplyMatrix3x3(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(9)
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3]! * b[c]!
        + a[r * 3 + 1]! * b[3 + c]!
        + a[r * 3 + 2]! * b[6 + c]!
    }
  }
  return out
}

function computeQuadToQuadHomography(
  src: readonly [Point2D, Point2D, Point2D, Point2D],
  dst: readonly [Point2D, Point2D, Point2D, Point2D],
): Float64Array | null {
  const hSrc = computeUnitToQuadHomography(src)
  const hDst = computeUnitToQuadHomography(dst)
  if (!hSrc || !hDst)
    return null
  const invSrc = invertMatrix3x3(hSrc)
  if (!invSrc)
    return null
  return multiplyMatrix3x3(hDst, invSrc)
}

function projectPoint(h: Float64Array, x: number, y: number): Point2D {
  const w = h[6]! * x + h[7]! * y + h[8]!
  return {
    x: (h[0]! * x + h[1]! * y + h[2]!) / w,
    y: (h[3]! * x + h[4]! * y + h[5]!) / w,
  }
}

function buildAffineQrTransform(finders: readonly [Point2D, Point2D, Point2D], size: number): Float64Array {
  const [tl, tr, bl] = finders
  const span = size - 7
  const ax = (tr.x - tl.x) / span
  const ay = (tr.y - tl.y) / span
  const bx = (bl.x - tl.x) / span
  const by = (bl.y - tl.y) / span
  const cx = tl.x - 3.5 * ax - 3.5 * bx
  const cy = tl.y - 3.5 * ay - 3.5 * by
  return new Float64Array([ax, bx, cx, ay, by, cy, 0, 0, 1])
}

function matchesAlignmentRatio(c0: number, c1: number, c2: number, moduleSize: number): boolean {
  const total = c0 + c1 + c2
  if (total < 3)
    return false
  const estMod = total / 3
  if (Math.abs(estMod - moduleSize) > moduleSize * 0.55)
    return false
  const tol = estMod * 0.65
  return Math.abs(c0 - estMod) < tol
    && Math.abs(c1 - estMod) < tol
    && Math.abs(c2 - estMod) < tol
}

function crossCheckAlignmentVertical(
  map: LuminanceMap,
  lx: number,
  startY: number,
  moduleSize: number,
): number | null {
  const maxRun = Math.max(3, Math.ceil(moduleSize * 2.2))
  let c1 = 0
  let y = startY
  while (y >= 0 && isDarkLocal(map, lx, y) && c1 <= maxRun) {
    c1++
    y--
  }
  if (c1 === 0 || c1 > maxRun)
    return null

  let c0 = 0
  while (y >= 0 && !isDarkLocal(map, lx, y) && c0 <= maxRun) {
    c0++
    y--
  }
  if (c0 === 0 || c0 > maxRun)
    return null

  let darkTop = 0
  while (y >= 0 && isDarkLocal(map, lx, y) && darkTop <= maxRun) {
    darkTop++
    y--
  }
  if (darkTop === 0)
    return null

  y = startY + 1
  while (y < map.height && isDarkLocal(map, lx, y) && c1 <= maxRun * 2) {
    c1++
    y++
  }
  if (c1 > maxRun * 2)
    return null

  let c2 = 0
  while (y < map.height && !isDarkLocal(map, lx, y) && c2 <= maxRun) {
    c2++
    y++
  }
  if (c2 === 0 || c2 > maxRun)
    return null

  let darkBot = 0
  while (y < map.height && isDarkLocal(map, lx, y) && darkBot <= maxRun) {
    darkBot++
    y++
  }
  if (darkBot === 0)
    return null

  if (!matchesAlignmentRatio(c0, c1, c2, moduleSize))
    return null

  return y - darkBot - c2 - c1 * 0.5
}

function scoreAlignment5x5(
  map: LuminanceMap,
  cx: number,
  cy: number,
  stepX: Point2D,
  stepY: Point2D,
): number {
  let matches = 0
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const expectDark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1
      const imgX = cx + dx * stepX.x + dy * stepY.x
      const imgY = cy + dx * stepX.y + dy * stepY.y
      const lx = Math.round(imgX - map.offsetX)
      const ly = Math.round(imgY - map.offsetY)
      if (lx < 0 || lx >= map.width || ly < 0 || ly >= map.height)
        continue
      const luma = sampleInterpolatedLuma(map, imgX, imgY)
      const threshold = sampleInterpolatedThreshold(map, imgX, imgY)
      const isDark = map.invert ? luma > threshold : luma < threshold
      if (isDark === expectDark)
        matches++
    }
  }
  return matches
}

function findBottomRightAlignments(
  map: LuminanceMap,
  predicted: Point2D,
  stepX: Point2D,
  stepY: Point2D,
  moduleSize: number,
  searchRadius: number,
): Point2D[] {
  const x0 = Math.max(0, Math.floor(predicted.x - searchRadius - map.offsetX))
  const x1 = Math.min(map.width - 1, Math.ceil(predicted.x + searchRadius - map.offsetX))
  const y0 = Math.max(0, Math.floor(predicted.y - searchRadius - map.offsetY))
  const y1 = Math.min(map.height - 1, Math.ceil(predicted.y + searchRadius - map.offsetY))

  const clusters: Array<{ x: number, y: number, score: number, dist: number, count: number }> = []

  for (let y = y0; y <= y1; y++) {
    let c0 = 0
    let c1 = 0
    let c2 = 0
    let state = 0

    for (let x = x0; x <= x1; x++) {
      const dark = isDarkLocal(map, x, y)
      if (state === 0) {
        if (!dark) {
          c0++
        }
        else if (c0 > 0) {
          c1 = 1
          state = 1
        }
      }
      else if (state === 1) {
        if (dark) {
          c1++
        }
        else {
          c2 = 1
          state = 2
        }
      }
      else {
        if (!dark) {
          c2++
        }
        else {
          if (matchesAlignmentRatio(c0, c1, c2, moduleSize)) {
            const cx = x - c2 - c1 * 0.5
            const cy = crossCheckAlignmentVertical(map, Math.round(cx), y, moduleSize)
            if (cy !== null) {
              const gx = cx + map.offsetX
              const gy = cy + map.offsetY
              const localMod = (c0 + c1 + c2) / 3
              const scale = localMod / Math.max(1, moduleSize)
              const scaledX = { x: stepX.x * scale, y: stepX.y * scale }
              const scaledY = { x: stepY.x * scale, y: stepY.y * scale }
              const templateScore = scoreAlignment5x5(map, gx, gy, scaledX, scaledY)
              if (templateScore >= 22) {
                const dist = Math.hypot(gx - predicted.x, gy - predicted.y)
                let merged = false
                for (const cl of clusters) {
                  if (Math.hypot(cl.x - gx, cl.y - gy) < Math.max(4, moduleSize * 2.5)) {
                    const n = cl.count + 1
                    cl.x = (cl.x * cl.count + gx) / n
                    cl.y = (cl.y * cl.count + gy) / n
                    cl.score = Math.max(cl.score, templateScore)
                    cl.dist = Math.min(cl.dist, dist)
                    cl.count = n
                    merged = true
                    break
                  }
                }
                if (!merged)
                  clusters.push({ x: gx, y: gy, score: templateScore, dist, count: 1 })
              }
            }
          }
          c0 = c2
          c1 = 1
          c2 = 0
          state = 1
        }
      }
    }
  }

  clusters.sort((a, b) => (b.score - a.score) || (a.dist - b.dist))
  const diagX = stepX.x + stepY.x
  const diagY = stepX.y + stepY.y
  const outermost = [...clusters].sort((a, b) => (b.x * diagX + b.y * diagY) - (a.x * diagX + a.y * diagY))
  const ordered: Point2D[] = []
  const pushUnique = (pt: { x: number, y: number }) => {
    if (!ordered.some(o => Math.hypot(o.x - pt.x, o.y - pt.y) < 2))
      ordered.push({ x: pt.x, y: pt.y })
  }
  for (const cl of clusters.slice(0, 3))
    pushUnique(cl)
  for (const cl of outermost.slice(0, 2))
    pushUnique(cl)
  return ordered
}

function sampleQrModules(
  map: LuminanceMap,
  homography: Float64Array,
  size: number,
  invert: boolean,
  multiSample: boolean,
): Uint8Array {
  const modules = new Uint8Array(size * size)
  const h0 = homography[0]!
  const h1 = homography[1]!
  const h2 = homography[2]!
  const h3 = homography[3]!
  const h4 = homography[4]!
  const h5 = homography[5]!
  const h6 = homography[6]!
  const h7 = homography[7]!
  const h8 = homography[8]!

  for (let my = 0; my < size; my++) {
    const rowOffset = my * size
    const cy = my + 0.5
    const yTermX = h1 * cy + h2
    const yTermY = h4 * cy + h5
    const yTermW = h7 * cy + h8
    for (let mx = 0; mx < size; mx++) {
      const cx = mx + 0.5
      const invW = 1 / (h6 * cx + yTermW)
      const imgX = (h0 * cx + yTermX) * invW
      const imgY = (h3 * cx + yTermY) * invW
      let luma = sampleInterpolatedLuma(map, imgX, imgY)
      if (multiSample) {
        const dx = h0 * invW * 0.16
        const dy = h3 * invW * 0.16
        const ex = h1 * invW * 0.16
        const ey = h4 * invW * 0.16
        luma = (luma * 2
          + sampleInterpolatedLuma(map, imgX - dx, imgY - dy)
          + sampleInterpolatedLuma(map, imgX + dx, imgY + dy)
          + sampleInterpolatedLuma(map, imgX - ex, imgY - ey)
          + sampleInterpolatedLuma(map, imgX + ex, imgY + ey)) / 6
      }
      const threshold = sampleInterpolatedThreshold(map, imgX, imgY)
      const isDark = invert ? luma > threshold : luma < threshold
      modules[rowOffset + mx] = isDark ? 1 : 0
    }
  }
  return modules
}

function tryDecodeWithVersion(
  map: LuminanceMap,
  finders: readonly [Point2D, Point2D, Point2D],
  moduleSize: number,
  version: number,
): DecodedQrFrameResult | null {
  const spec = getQrVersionSpec(version)
  if (!spec)
    return null
  const { size } = spec
  const [tl, tr, bl] = finders

  const affineH = buildAffineQrTransform(finders, size)
  const transforms: Float64Array[] = []

  if (version >= 2) {
    const stepX: Point2D = { x: affineH[0]!, y: affineH[3]! }
    const stepY: Point2D = { x: affineH[1]!, y: affineH[4]! }
    const predBrAlign = projectPoint(affineH, size - 6.5, size - 6.5)
    const searchRadius = Math.max(16, moduleSize * Math.min(26, Math.max(6, size * 0.22)))
    const brAligns = findBottomRightAlignments(map, predBrAlign, stepX, stepY, moduleSize, searchRadius)
    for (const brAlign of brAligns) {
      const projH = computeQuadToQuadHomography(
        [
          { x: 3.5, y: 3.5 },
          { x: size - 3.5, y: 3.5 },
          { x: size - 6.5, y: size - 6.5 },
          { x: 3.5, y: size - 3.5 },
        ],
        [tl, tr, brAlign, bl],
      )
      if (projH)
        transforms.push(projH)
    }
  }
  transforms.push(affineH)

  for (const h of transforms) {
    for (const multiSample of [false, true]) {
      const sampled = sampleQrModules(map, h, size, map.invert, multiSample)
      const decoded = decodeQrMatrix(sampled, size)
      if (decoded) {
        const corners: [Point2D, Point2D, Point2D, Point2D] = [
          projectPoint(h, 0, 0),
          projectPoint(h, size, 0),
          projectPoint(h, size, size),
          projectPoint(h, 0, size),
        ]
        return {
          detected: true,
          version: decoded.version,
          mask: decoded.mask,
          payload: decoded.payload,
          correctedBytes: decoded.correctedBytes,
          corners,
          trackerState: {
            finders: [tl, tr, bl],
            moduleSize,
            version: decoded.version,
            invert: map.invert,
          },
        }
      }
    }
  }

  return null
}

function sampleVersionBitsDirectly(map: LuminanceMap, homography: Float64Array, size: number): number | null {
  const sampleBit = (mx: number, my: number): number => {
    const pt = projectPoint(homography, mx + 0.5, my + 0.5)
    const luma = sampleInterpolatedLuma(map, pt.x, pt.y)
    const threshold = sampleInterpolatedThreshold(map, pt.x, pt.y)
    return (map.invert ? luma > threshold : luma < threshold) ? 1 : 0
  }

  let trBits = 0
  for (let i = 0; i < 18; i++)
    trBits |= sampleBit(size - 11 + (i % 3), Math.floor(i / 3)) << i
  const trVer = decodeVersionBits(trBits)
  if (trVer !== null)
    return trVer

  let blBits = 0
  for (let i = 0; i < 18; i++)
    blBits |= sampleBit(Math.floor(i / 3), size - 11 + (i % 3)) << i
  return decodeVersionBits(blBits)
}

function estimateCandidateVersions(
  map: LuminanceMap,
  finders: readonly [Point2D, Point2D, Point2D],
  moduleSize: number,
  previousVersion?: number,
): number[] {
  const [tl, tr, bl] = finders
  const dTop = Math.hypot(tr.x - tl.x, tr.y - tl.y)
  const dLeft = Math.hypot(bl.x - tl.x, bl.y - tl.y)
  const estDim = ((dTop + dLeft) * 0.5) / moduleSize + 7
  const estVersion = Math.max(1, Math.min(40, Math.round((estDim - 17) / 4)))

  const ordered: number[] = []
  const add = (v: number | undefined | null) => {
    if (v !== undefined && v !== null && v >= 1 && v <= 40 && !ordered.includes(v))
      ordered.push(v)
  }

  if (previousVersion && Math.abs(previousVersion - estVersion) <= 2)
    add(previousVersion)

  if (!previousVersion && estVersion >= 7) {
    const spec = getQrVersionSpec(estVersion)
    if (spec) {
      const affineH = buildAffineQrTransform(finders, spec.size)
      const bchVersion = sampleVersionBitsDirectly(map, affineH, spec.size)
      if (bchVersion && Math.abs(bchVersion - estVersion) <= 3)
        add(bchVersion)
    }
  }

  add(estVersion)
  add(estVersion - 1)
  add(estVersion + 1)
  add(estVersion - 2)
  add(estVersion + 2)

  return ordered
}

function decodeFromFullMap(
  fullMap: LuminanceMap,
  height: number,
  invert: boolean,
): DecodedQrFrameResult | null {
  fullMap.invert = invert
  const rowStep = Math.max(2, Math.floor(height / 380))
  const candidates = scanFinderRegion(fullMap, rowStep)
  const detectedFinders = selectThreeFinders(fullMap, candidates)
  if (!detectedFinders)
    return null
  const candidateVersions = estimateCandidateVersions(fullMap, detectedFinders.finders, detectedFinders.moduleSize)
  for (const version of candidateVersions) {
    const result = tryDecodeWithVersion(fullMap, detectedFinders.finders, detectedFinders.moduleSize, version)
    if (result)
      return result
  }
  return null
}

export function decodeSingleQrFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  previousTracker?: QrTrackerState,
): DecodedQrFrameResult {
  if (previousTracker) {
    const trackedFinders = trackThreeFinders(rgba, width, height, previousTracker)
    if (trackedFinders) {
      const { finders, moduleSize } = trackedFinders
      const [tl, tr, bl] = finders
      const estBr = { x: tr.x + bl.x - tl.x, y: tr.y + bl.y - tl.y }
      const margin = Math.max(32, moduleSize * 16)
      const minX = Math.min(tl.x, tr.x, bl.x, estBr.x) - margin
      const maxX = Math.max(tl.x, tr.x, bl.x, estBr.x) + margin
      const minY = Math.min(tl.y, tr.y, bl.y, estBr.y) - margin
      const maxY = Math.max(tl.y, tr.y, bl.y, estBr.y) + margin

      const sampleMap = buildLuminanceRegion(rgba, width, height, minX, maxX, minY, maxY, 10, 10, previousTracker.invert)
      const candidateVersions = estimateCandidateVersions(sampleMap, finders, moduleSize, previousTracker.version)
      for (const version of candidateVersions) {
        const result = tryDecodeWithVersion(sampleMap, finders, moduleSize, version)
        if (result)
          return result
      }
    }
  }

  const fullMap = buildLuminanceRegion(rgba, width, height, 0, width, 0, height, 16, 12, false)
  const normalResult = decodeFromFullMap(fullMap, height, false)
  if (normalResult)
    return normalResult

  const invertedResult = decodeFromFullMap(fullMap, height, true)
  if (invertedResult)
    return invertedResult

  return {
    detected: false,
    correctedBytes: 0,
  }
}

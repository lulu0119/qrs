import { encode as uqrEncode } from 'uqr'
import { describe, expect, it } from 'vitest'
import {
  createFountainDecoder,
  createFountainEncoder,
  decodePacketFromQrPayload,
  decodeQrMatrix,
  decodeSingleQrFrame,
  DEFAULT_QUIET_ZONE,
  encodePacketForQr,
  encodeQrRawBytes,
  QR_VERSION_SPECS,
  renderQrToRgba,
  rsDecode,
  rsEncode,
} from '../src/index'

function makePrng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeTestData(length: number, seed: number): Uint8Array {
  const rand = makePrng(seed)
  const data = new Uint8Array(length)
  for (let i = 0; i < length; i++)
    data[i] = Math.floor(rand() * 256)
  return data
}

function rotateRgba90(rgba: Uint8ClampedArray, width: number, height: number): { rgba: Uint8ClampedArray, width: number, height: number } {
  const out = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4
      const nx = height - 1 - y
      const ny = x
      const dst = (ny * height + nx) * 4
      out[dst] = rgba[src]!
      out[dst + 1] = rgba[src + 1]!
      out[dst + 2] = rgba[src + 2]!
      out[dst + 3] = 255
    }
  }
  return { rgba: out, width: height, height: width }
}

function applyPerspectiveAndCameraNoise(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  options: { invert?: boolean, skewX?: number, skewY?: number, noise?: number, glare?: boolean, seed?: number },
): { rgba: Uint8ClampedArray, width: number, height: number } {
  const outW = Math.round(srcW * 1.24)
  const outH = Math.round(srcH * 1.24)
  const out = new Uint8ClampedArray(outW * outH * 4)
  const rand = makePrng(options.seed ?? 99)
  const skewX = options.skewX ?? 0.08
  const skewY = options.skewY ?? 0.05
  const noiseAmp = options.noise ?? 10
  const invert = options.invert ?? false

  const ox = (outW - srcW) * 0.5
  const oy = (outH - srcH) * 0.5

  for (let y = 0; y < outH; y++) {
    const ny = (y - outH * 0.5) / (outH * 0.5)
    for (let x = 0; x < outW; x++) {
      const nx = (x - outW * 0.5) / (outW * 0.5)
      const denom = 1 + skewX * nx + skewY * ny
      const sx = (x - ox) / denom
      const sy = (y - oy) / denom

      let val = 235
      if (sx >= 0 && sx < srcW - 1 && sy >= 0 && sy < srcH - 1) {
        const ix = Math.floor(sx)
        const iy = Math.floor(sy)
        const fx = sx - ix
        const fy = sy - iy
        const v00 = src[(iy * srcW + ix) * 4]!
        const v10 = src[(iy * srcW + ix + 1) * 4]!
        const v01 = src[((iy + 1) * srcW + ix) * 4]!
        const v11 = src[((iy + 1) * srcW + ix + 1) * 4]!
        val = (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy
      }

      if (invert)
        val = 255 - val

      const lighting = 0.84 + 0.16 * (1 - 0.5 * nx + 0.3 * ny)
      const glareBoost = options.glare ? Math.exp(-((nx - 0.25) ** 2 + (ny + 0.2) ** 2) * 14) * 55 : 0
      const n = (rand() - 0.5) * 2 * noiseAmp
      const pixel = Math.max(0, Math.min(255, Math.round(val * lighting + glareBoost + n)))

      const dst = (y * outW + x) * 4
      out[dst] = pixel
      out[dst + 1] = pixel
      out[dst + 2] = pixel
      out[dst + 3] = 255
    }
  }

  return { rgba: out, width: outW, height: outH }
}

describe('adaptive ISO/IEC 18004 QR codec (v1-v40)', () => {
  it('matches uqr bit-for-bit across all 40 versions and all 8 masks', () => {
    for (const spec of QR_VERSION_SPECS) {
      const payload = makeTestData(Math.min(spec.maxBytePayload, 12 + spec.version * 11), 100 + spec.version)
      const mask = spec.version & 7
      const ours = encodeQrRawBytes(payload, { version: spec.version, mask })
      const ref = uqrEncode(Array.from(payload), {
        ecc: 'L',
        minVersion: spec.version,
        maxVersion: spec.version,
        maskPattern: mask,
        border: 0,
        boostEcc: false,
      })

      expect(ours.size).toBe(ref.size)
      for (let y = 0; y < ours.size; y++) {
        for (let x = 0; x < ours.size; x++)
          expect(ours.modules[y * ours.size + x]).toBe(ref.data[y]![x] ? 1 : 0)
      }

      const decoded = decodeQrMatrix(ours.modules, ours.size)
      expect(decoded).not.toBeNull()
      expect(decoded!.version).toBe(spec.version)
      expect(decoded!.mask).toBe(mask)
      expect(decoded!.payload).toEqual(payload)
    }
  })

  it('corrects up to 15 corrupted bytes per RS(148,118) block', () => {
    const data = makeTestData(118, 7)
    const codeword = rsEncode(data, 30)
    const corrupted = codeword.slice()
    for (let i = 0; i < 15; i++)
      corrupted[i * 9] = corrupted[i * 9]! ^ (0x31 + i)

    const decoded = rsDecode(corrupted, 30)
    expect(decoded).not.toBeNull()
    expect(decoded!.correctedErrors).toBe(15)
    expect(decoded!.data).toEqual(data)
  })
})

describe('banded GF(256) fountain codec with dynamic whitening', () => {
  it('reconstructs data across variable slice sizes with heavy packet loss', () => {
    const raw = makeTestData(48 * 1024, 2026)
    const rand = makePrng(33)
    const encoder = createFountainEncoder(raw, { symbolSize: 800, random: rand })
    const decoder = createFountainDecoder({
      sessionId: encoder.sessionId,
      totalBytes: encoder.totalBytes,
      symbolCount: encoder.symbolCount,
      symbolSize: encoder.symbolSize,
      compressed: encoder.compressed,
    })

    let emitted = 0
    while (!decoder.isSolved && emitted < encoder.symbolCount * 3) {
      const packet = encoder.nextPacket()
      emitted++
      if (rand() < 0.25)
        continue
      const wire = encodePacketForQr(packet)
      const parsed = decodePacketFromQrPayload(wire)
      expect(parsed).not.toBeNull()
      decoder.addPacket(parsed!)
    }

    expect(decoder.isSolved).toBe(true)
    expect(decoder.receivedPackets).toBeLessThan(Math.ceil(encoder.symbolCount * 1.15))
    expect(decoder.reconstruct()).toEqual(raw)
  })

  it('round-trips both Raw Binary and Scanner URL prefixed payloads', () => {
    const raw = makeTestData(4096, 88)
    const encoder = createFountainEncoder(raw, { symbolSize: 600, random: makePrng(5) })
    const packet = encoder.nextPacket()

    const rawWire = encodePacketForQr(packet, '')
    const urlWire = encodePacketForQr(packet, 'https://qrs-hyper.mukae.workers.dev/#')
    const parsedRaw = decodePacketFromQrPayload(rawWire)
    const parsedUrl = decodePacketFromQrPayload(urlWire)

    expect(parsedRaw).not.toBeNull()
    expect(parsedUrl).not.toBeNull()
    expect(parsedRaw!.packetId).toBe(packet.packetId)
    expect(parsedUrl!.packetId).toBe(packet.packetId)
    expect(parsedRaw!.symbol).toEqual(packet.symbol)
    expect(parsedUrl!.symbol).toEqual(packet.symbol)
  })
})

describe('single-QR optical decoder & ROI tracker', () => {
  it('decodes rotated, perspective-skewed, noisy, glare, and inverted QR frames', () => {
    const raw = makeTestData(12 * 1024, 777)
    const encoder = createFountainEncoder(raw, { symbolSize: 1000, random: makePrng(12) })
    const packet = encoder.nextPacket()
    const payload = encodePacketForQr(packet)
    const encoded = encodeQrRawBytes(payload, { mask: 5 })
    const rendered = renderQrToRgba(encoded, DEFAULT_QUIET_ZONE, 6)

    const clean = decodeSingleQrFrame(rendered.rgba, rendered.width, rendered.height)
    expect(clean.detected).toBe(true)
    expect(clean.version).toBe(encoded.version)
    expect(clean.payload).toEqual(payload)

    const tracked = decodeSingleQrFrame(rendered.rgba, rendered.width, rendered.height, clean.trackerState)
    expect(tracked.detected).toBe(true)
    expect(tracked.payload).toEqual(payload)

    let rot = { rgba: rendered.rgba, width: rendered.width, height: rendered.height }
    for (let step = 1; step <= 3; step++) {
      rot = rotateRgba90(rot.rgba, rot.width, rot.height)
      const res = decodeSingleQrFrame(rot.rgba, rot.width, rot.height)
      expect(res.detected).toBe(true)
      expect(res.payload).toEqual(payload)
    }

    const skewed = applyPerspectiveAndCameraNoise(rendered.rgba, rendered.width, rendered.height, {
      skewX: 0.09,
      skewY: 0.06,
      noise: 12,
      glare: true,
      seed: 42,
    })
    const skewedDecoded = decodeSingleQrFrame(skewed.rgba, skewed.width, skewed.height)
    expect(skewedDecoded.detected).toBe(true)
    expect(skewedDecoded.payload).toEqual(payload)

    const inverted = applyPerspectiveAndCameraNoise(rendered.rgba, rendered.width, rendered.height, {
      invert: true,
      skewX: 0.04,
      skewY: 0.03,
      noise: 6,
      seed: 99,
    })
    const invertedDecoded = decodeSingleQrFrame(inverted.rgba, inverted.width, inverted.height)
    expect(invertedDecoded.detected).toBe(true)
    expect(invertedDecoded.payload).toEqual(payload)
  })
})

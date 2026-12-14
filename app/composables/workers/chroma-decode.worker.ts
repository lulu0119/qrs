import type {
  FountainDecoder,
  Point2D,
  QrTrackerState,
} from 'chroma-fountain'
import {
  createFountainDecoder,
  decodePacketFromQrPayload,
  decodeSingleQrFrame,
} from 'chroma-fountain'

export interface WorkerFrameReport {
  detected: boolean
  decodeMs: number
  version?: number
  corners?: [Point2D, Point2D, Point2D, Point2D]
  correctedBytes: number
  rawPayloadBytes: number
  sessionId?: number
  totalBytes?: number
  symbolCount?: number
  symbolSize?: number
  packetId?: number
  rank?: number
  receivedPackets?: number
  accepted: boolean
  duplicate: boolean
  solved: boolean
  sessionMismatch?: boolean
  pivotStatus?: Uint8Array
  decodedData?: ArrayBuffer
}

interface WorkerDecodeBitmapRequest {
  id: number
  type: 'decodeBitmap'
  bitmap: ImageBitmap
}

interface WorkerDecodeRgbaRequest {
  id: number
  type: 'decodeRgba'
  buffer: ArrayBuffer
  width: number
  height: number
}

interface WorkerControlRequest {
  id: number
  type: 'reset'
}

type WorkerRequest = WorkerDecodeBitmapRequest | WorkerDecodeRgbaRequest | WorkerControlRequest

let trackerState: QrTrackerState | undefined
let decoder: FountainDecoder | null = null
let offscreenCanvas: OffscreenCanvas | null = null
let offscreenCtx: OffscreenCanvasRenderingContext2D | null = null

function resetState(): void {
  trackerState = undefined
  decoder = null
}

function processRgbaFrame(rgba: Uint8ClampedArray, width: number, height: number): WorkerFrameReport {
  const t0 = performance.now()
  const frame = decodeSingleQrFrame(rgba, width, height, trackerState)
  const decodeMs = performance.now() - t0

  if (!frame.detected || !frame.payload) {
    trackerState = undefined
    return {
      detected: false,
      decodeMs,
      correctedBytes: 0,
      rawPayloadBytes: 0,
      accepted: false,
      duplicate: false,
      solved: false,
    }
  }

  trackerState = frame.trackerState
  const packet = decodePacketFromQrPayload(frame.payload)
  if (!packet) {
    return {
      detected: true,
      decodeMs,
      version: frame.version,
      corners: frame.corners,
      correctedBytes: frame.correctedBytes,
      rawPayloadBytes: frame.payload.length,
      accepted: false,
      duplicate: false,
      solved: false,
    }
  }

  if (
    decoder
    && !decoder.isSolved
    && (
      decoder.sessionId !== packet.sessionId
      || decoder.symbolCount !== packet.symbolCount
      || decoder.symbolSize !== packet.symbolSize
      || decoder.totalBytes !== packet.totalBytes
    )
  ) {
    return {
      detected: true,
      decodeMs,
      version: frame.version,
      corners: frame.corners,
      correctedBytes: frame.correctedBytes,
      rawPayloadBytes: frame.payload.length,
      sessionId: packet.sessionId,
      totalBytes: packet.totalBytes,
      symbolCount: packet.symbolCount,
      symbolSize: packet.symbolSize,
      accepted: false,
      duplicate: false,
      solved: false,
      sessionMismatch: true,
    }
  }

  if (
    !decoder
    || decoder.sessionId !== packet.sessionId
    || decoder.symbolCount !== packet.symbolCount
    || decoder.symbolSize !== packet.symbolSize
    || decoder.totalBytes !== packet.totalBytes
  ) {
    decoder = createFountainDecoder({
      sessionId: packet.sessionId,
      totalBytes: packet.totalBytes,
      symbolCount: packet.symbolCount,
      symbolSize: packet.symbolSize,
      compressed: packet.compressed,
    })
  }

  const outcome = decoder.addPacket(packet)
  let decodedData: ArrayBuffer | undefined
  if (outcome.solved) {
    const raw = decoder.reconstruct()
    if (raw) {
      const copy = new Uint8Array(raw.byteLength)
      copy.set(raw)
      decodedData = copy.buffer
    }
  }

  return {
    detected: true,
    decodeMs,
    version: frame.version,
    corners: frame.corners,
    correctedBytes: frame.correctedBytes,
    rawPayloadBytes: frame.payload.length,
    sessionId: decoder.sessionId,
    totalBytes: decoder.totalBytes,
    symbolCount: decoder.symbolCount,
    symbolSize: decoder.symbolSize,
    packetId: packet.packetId,
    rank: outcome.rank,
    receivedPackets: outcome.receivedPackets,
    accepted: outcome.accepted,
    duplicate: outcome.duplicate,
    solved: decodedData !== undefined,
    sessionMismatch: false,
    pivotStatus: decoder.getPivotStatus(),
    decodedData,
  }
}

function getOffscreenContext(width: number, height: number): OffscreenCanvasRenderingContext2D {
  if (!offscreenCanvas || offscreenCanvas.width !== width || offscreenCanvas.height !== height) {
    offscreenCanvas = new OffscreenCanvas(width, height)
    offscreenCtx = offscreenCanvas.getContext('2d', { willReadFrequently: true })
  }
  if (!offscreenCtx)
    throw new Error('Unable to acquire 2D context on OffscreenCanvas')
  return offscreenCtx
}

const workerScope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
  postMessage: (message: unknown, transfer?: Transferable[]) => void
}

workerScope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data
  try {
    if (msg.type === 'reset') {
      resetState()
      workerScope.postMessage({ id: msg.id, ok: true })
      return
    }

    if (msg.type === 'decodeBitmap') {
      const bitmap = msg.bitmap
      const width = bitmap.width
      const height = bitmap.height
      const ctx = getOffscreenContext(width, height)
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
      const imageData = ctx.getImageData(0, 0, width, height)
      const report = processRgbaFrame(imageData.data, width, height)
      const transfers: Transferable[] = []
      if (report.decodedData)
        transfers.push(report.decodedData)
      workerScope.postMessage({ id: msg.id, ok: true, result: report }, transfers)
      return
    }

    if (msg.type === 'decodeRgba') {
      const rgba = new Uint8ClampedArray(msg.buffer)
      const report = processRgbaFrame(rgba, msg.width, msg.height)
      const transfers: Transferable[] = []
      if (report.decodedData)
        transfers.push(report.decodedData)
      workerScope.postMessage({ id: msg.id, ok: true, result: report }, transfers)
    }
  }
  catch (err) {
    workerScope.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

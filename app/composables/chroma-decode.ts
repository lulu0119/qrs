import type { WorkerFrameReport } from './workers/chroma-decode.worker'
import ChromaDecodeWorker from './workers/chroma-decode.worker?worker'

export interface ChromaDecodeWorkerClient {
  decodeBitmap: (bitmap: ImageBitmap) => Promise<WorkerFrameReport>
  decodeRgba: (rgba: Uint8ClampedArray, width: number, height: number) => Promise<WorkerFrameReport>
  reset: () => Promise<void>
  dispose: () => void
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
}

export function createChromaDecodeWorker(): ChromaDecodeWorkerClient {
  const worker = new ChromaDecodeWorker()
  const pending = new Map<number, PendingRequest>()
  let nextId = 1

  worker.addEventListener('message', (event: MessageEvent<{ id: number, ok: boolean, result?: unknown, error?: string }>) => {
    const { id, ok, result, error } = event.data
    const entry = pending.get(id)
    if (!entry)
      return
    pending.delete(id)
    if (ok)
      entry.resolve(result)
    else
      entry.reject(new Error(error || 'QR decode worker failed'))
  })

  worker.addEventListener('error', (event) => {
    const err = new Error(event.message || 'QR decode worker error')
    for (const entry of pending.values())
      entry.reject(err)
    pending.clear()
  })

  function send<T>(payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = nextId++
      pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
      })
      worker.postMessage({ ...payload, id }, transfer)
    })
  }

  return {
    decodeBitmap(bitmap: ImageBitmap) {
      return send<WorkerFrameReport>({ type: 'decodeBitmap', bitmap }, [bitmap])
    },
    decodeRgba(rgba: Uint8ClampedArray, width: number, height: number) {
      const copy = new Uint8ClampedArray(rgba)
      return send<WorkerFrameReport>({ type: 'decodeRgba', buffer: copy.buffer, width, height }, [copy.buffer])
    },
    reset() {
      return send<void>({ type: 'reset' })
    },
    dispose() {
      for (const entry of pending.values())
        entry.reject(new Error('QR decode worker disposed'))
      pending.clear()
      worker.terminate()
    },
  }
}

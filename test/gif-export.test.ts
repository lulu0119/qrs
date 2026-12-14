import { expect, it, vi } from 'vitest'
import { encodeGif } from '../utils/gif-export'

const data = new TextEncoder().encode('A small GIF transfer')
const options = { data, sliceSize: 1000, frames: 1, fps: 10, size: 256, prefix: '' }

it('exports a recoverable single-frame transfer', async () => {
  const bytes = await encodeGif(options)
  expect(new TextDecoder().decode(bytes!.slice(0, 6))).toBe('GIF89a')
})

it('rejects sequences that cannot contain enough information', async () => {
  await expect(encodeGif({ ...options, sliceSize: 1 }))
    .rejects
    .toThrow('Increase the multiplier or frame count')
})

it('does not return a GIF when cancelled after the final frame', async () => {
  const controller = new AbortController()
  expect(await encodeGif({ ...options, signal: controller.signal, onProgress: () => controller.abort() }))
    .toBeUndefined()
})

it('exports multi-frame sequences cleanly with banded GF(256) fountain encoding', async () => {
  const bytes = await encodeGif({ ...options, sliceSize: 4, frames: 8, size: 256 })
  expect(new TextDecoder().decode(bytes!.slice(0, 6))).toBe('GIF89a')
})

it('does no work when already cancelled', async () => {
  const controller = new AbortController()
  const onProgress = vi.fn()
  controller.abort()
  expect(await encodeGif({ ...options, signal: controller.signal, onProgress })).toBeUndefined()
  expect(onProgress).not.toHaveBeenCalled()
})

<script lang="ts" setup>
import type { WorkerFrameReport } from '~/composables/workers/chroma-decode.worker'
import { readFileHeaderMetaFromBuffer } from 'luby-transform'
import { createCameraQueue, resolvePreferredCamera } from '~~/utils/camera'
import { createChromaDecodeWorker } from '~/composables/chroma-decode'
import { useKiloBytesNumberFormat } from '~/composables/intlNumberFormat'
import { useBytesRate } from '~/composables/timeseries'
import { CameraSignalStatus } from '~/types'

const props = withDefaults(defineProps<{
  maxScansPerSecond?: number
}>(), {
  maxScansPerSecond: 60,
})

const bytesReceived = ref(0)
const totalValidBytesReceived = ref(0)
const shutterCount = ref(0)

const { formatted: currentValidBytesSpeedFormatted } = useBytesRate(totalValidBytesReceived, {
  interval: 250,
  timeWindow: 1000,
  type: 'counter',
  sampleRate: 50,
  maxDataPoints: 100,
})

const { formatted: currentBytesFormatted } = useBytesRate(bytesReceived, {
  interval: 250,
  timeWindow: 1000,
  type: 'counter',
  sampleRate: 50,
  maxDataPoints: 100,
})

const { bytesRate: fps } = useBytesRate(shutterCount, {
  interval: 250,
  timeWindow: 1000,
  type: 'counter',
  sampleRate: 50,
  maxDataPoints: 100,
})

const devices = shallowRef<MediaDeviceInfo[]>([])
const cameraSignalStatus = ref(CameraSignalStatus.Waiting)
const cameras = computed(() => devices.value.filter(i => i.kind === 'videoinput' && i.deviceId))
const selectedCamera = useLocalStorage('qrs-camera-choice', '')
const preferredCamera = computed(() => resolvePreferredCamera(selectedCamera.value, cameras.value))
const activeCamera = ref<string>()

const error = ref<any>()
const video = shallowRef<HTMLVideoElement>()
const videoWidth = ref(0)
const videoHeight = ref(0)

let activeStream: MediaStream | null = null
let captureInFlight = false
let captureLoopRunning = false
let fallbackCanvas: HTMLCanvasElement | null = null
let fallbackCtx: CanvasRenderingContext2D | null = null
let lastCaptureAt = 0

const supportsOffscreenBitmap = typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function'

function stopCameraStream() {
  if (activeStream) {
    for (const track of activeStream.getTracks())
      track.stop()
    activeStream = null
  }
  if (video.value)
    video.value.srcObject = null
}

async function openCameraStream(targetCamera: string) {
  if (!navigator?.mediaDevices?.getUserMedia) {
    cameraSignalStatus.value = CameraSignalStatus.NotSupported
    return
  }

  stopCameraStream()
  const videoConstraint: MediaTrackConstraints = targetCamera === 'environment'
    ? {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920, min: 1280 },
        height: { ideal: 1080, min: 720 },
        frameRate: { ideal: 60, min: 30 },
      }
    : {
        deviceId: { exact: targetCamera },
        width: { ideal: 1920, min: 1280 },
        height: { ideal: 1080, min: 720 },
        frameRate: { ideal: 60, min: 30 },
      }

  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false })
  }
  catch {
    const fallbackConstraint: MediaTrackConstraints = targetCamera === 'environment'
      ? { facingMode: 'environment' }
      : { deviceId: { exact: targetCamera } }
    stream = await navigator.mediaDevices.getUserMedia({ video: fallbackConstraint, audio: false })
  }

  activeStream = stream
  if (video.value) {
    video.value.srcObject = stream
    await video.value.play().catch(() => {})
    updateCameraStatus()
  }
}

async function updateDevices() {
  try {
    devices.value = await navigator.mediaDevices?.enumerateDevices() ?? []
  }
  catch (e) {
    console.error(e)
  }
}

function getActiveCameraSettings(): MediaTrackSettings {
  return activeStream?.getVideoTracks()[0]?.getSettings() ?? {}
}

function updateCameraStatus() {
  try {
    if (!(navigator && 'mediaDevices' in navigator && 'getUserMedia' in navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')) {
      cameraSignalStatus.value = CameraSignalStatus.NotSupported
      return
    }

    videoHeight.value = video.value?.videoHeight ?? 0
    videoWidth.value = video.value?.videoWidth ?? 0

    if (videoWidth.value === 0 || videoHeight.value === 0) {
      cameraSignalStatus.value = CameraSignalStatus.Waiting
      return
    }

    cameraSignalStatus.value = CameraSignalStatus.Ready
  }
  catch (e) {
    console.error(e)
    if ((e as Error).name === 'NotAllowedError' || (e as Error).name === 'NotFoundError') {
      cameraSignalStatus.value = CameraSignalStatus.NotGranted
      return
    }
    error.value = e
  }
}

const cameraQueue = createCameraQueue({
  getPreferredCamera: () => preferredCamera.value,
  listCameras: async () => {
    await updateDevices()
    return cameras.value
  },
  getActiveSettings: getActiveCameraSettings,
  switchCamera: async id => openCameraStream(id),
  onSettled(deviceId) {
    activeCamera.value = deviceId
    updateCameraStatus()
  },
  onError(e) {
    console.error(e)
    error.value = e
    if ((e as Error)?.name === 'NotAllowedError' || (e as Error)?.name === 'NotFoundError')
      cameraSignalStatus.value = CameraSignalStatus.NotGranted
    else
      updateCameraStatus()
  },
})

watch(preferredCamera, (camera) => {
  if (selectedCamera.value && camera === 'environment' && cameras.value.some(i => i.label))
    selectedCamera.value = ''
})

const decoderWorker = createChromaDecodeWorker()

const k = ref(0)
const bytes = ref(0)
const symbolSize = ref(0)
const checksum = ref(0)
const decodedBlocks = ref(0)
const receivedPackets = ref(0)
const startTime = ref(0)
const endTime = ref(0)

const dataUrl = ref<string>()
const dots = useTemplateRef<HTMLDivElement[]>('dots')
const status = ref<number[]>([])
const receivedBytes = computed(() => Math.min(bytes.value, decodedBlocks.value * symbolSize.value))

const filename = ref<string | undefined>()
const contentType = ref<string | undefined>()
const textContent = ref<string | undefined>()
const dataType = ref<'file' | 'link'>('file')

const bytesFormatted = useKiloBytesNumberFormat(computed(() => (bytes.value / 1024).toFixed(2)))
const receivedBytesFormatted = useKiloBytesNumberFormat(computed(() => (receivedBytes.value / 1024).toFixed(2)))

function pulse(index: number) {
  const el = dots.value?.[index]
  if (!el)
    return
  el.style.transition = 'none'
  el.style.transform = 'scale(1.3)'
  el.style.filter = 'hue-rotate(-90deg)'
  void el.offsetWidth
  el.style.transition = 'transform 0.3s, filter 0.3s'
  el.style.transform = 'none'
  el.style.filter = 'none'
}

function toDataURL(data: Uint8Array, type: string): string {
  type ||= 'application/octet-stream'
  const copy = new Uint8Array(data.byteLength)
  copy.set(data)
  return URL.createObjectURL(new Blob([copy], { type }))
}

function handleReport(report: WorkerFrameReport) {
  cameraSignalStatus.value = CameraSignalStatus.Ready
  if (!report.detected)
    return

  bytesReceived.value += report.rawPayloadBytes
  if (!report.duplicate && report.sessionId)
    shutterCount.value += 1

  if (!report.sessionId)
    return

  if (checksum.value !== report.sessionId) {
    if (k.value && !dataUrl.value) {
      // eslint-disable-next-line no-alert
      if (!window.confirm('Scanned different files. You have unfinished transmission, are you sure to start a new one?')) {
        return
      }
      if (report.sessionMismatch) {
        void decoderWorker.reset()
        checksum.value = 0
        k.value = 0
        decodedBlocks.value = 0
        receivedPackets.value = 0
        status.value = []
        return
      }
    }
    checksum.value = report.sessionId
    bytes.value = report.totalBytes ?? 0
    k.value = report.symbolCount ?? 0
    symbolSize.value = report.symbolSize ?? 0
    startTime.value = now()
    endTime.value = 0
    filename.value = undefined
    contentType.value = undefined
    textContent.value = undefined
    dataUrl.value = undefined
    dataType.value = 'file'
  }
  else if (endTime.value) {
    return
  }

  error.value = undefined
  k.value = report.symbolCount ?? k.value
  bytes.value = report.totalBytes ?? bytes.value
  symbolSize.value = report.symbolSize ?? symbolSize.value
  decodedBlocks.value = report.rank ?? decodedBlocks.value
  receivedPackets.value = report.receivedPackets ?? receivedPackets.value
  totalValidBytesReceived.value = receivedBytes.value

  if (report.pivotStatus)
    status.value = Array.from(report.pivotStatus)
  if (report.packetId !== undefined && report.packetId < k.value)
    pulse(report.packetId)

  if (report.solved && report.decodedData) {
    endTime.value = now()
    const merged = new Uint8Array(report.decodedData)
    const [mergedData, meta] = readFileHeaderMetaFromBuffer(merged)
    dataUrl.value = toDataURL(mergedData, meta.contentType)
    filename.value = meta.filename
    contentType.value = meta.contentType

    if (contentType.value.startsWith('text/')) {
      const text = new TextDecoder().decode(mergedData)
      textContent.value = text
      if (/^https?:\/\//.test(text)) {
        dataType.value = 'link'
        setTimeout(() => {
          try {
            window.open(text, '_blank')
          }
          catch (e) {
            console.error(e)
          }
        }, 250)
      }
    }
  }
}

async function captureAndDecodeFrame() {
  if (captureInFlight || endTime.value)
    return
  const el = video.value
  if (!el || el.readyState < 2 || !el.videoWidth || !el.videoHeight)
    return

  const current = now()
  const minInterval = 1000 / Math.max(1, props.maxScansPerSecond)
  if (current - lastCaptureAt < minInterval - 1.5)
    return

  lastCaptureAt = current
  videoWidth.value = el.videoWidth
  videoHeight.value = el.videoHeight
  captureInFlight = true

  try {
    let report: WorkerFrameReport
    if (supportsOffscreenBitmap) {
      const bitmap = await createImageBitmap(el)
      report = await decoderWorker.decodeBitmap(bitmap)
    }
    else {
      if (!fallbackCanvas || fallbackCanvas.width !== videoWidth.value || fallbackCanvas.height !== videoHeight.value) {
        fallbackCanvas = document.createElement('canvas')
        fallbackCanvas.width = videoWidth.value
        fallbackCanvas.height = videoHeight.value
        fallbackCtx = fallbackCanvas.getContext('2d', { willReadFrequently: true })
      }
      if (!fallbackCtx)
        return
      fallbackCtx.drawImage(el, 0, 0, videoWidth.value, videoHeight.value)
      const imageData = fallbackCtx.getImageData(0, 0, videoWidth.value, videoHeight.value)
      report = await decoderWorker.decodeRgba(imageData.data, videoWidth.value, videoHeight.value)
    }
    handleReport(report)
  }
  catch (e) {
    error.value = e
    console.error(e)
  }
  finally {
    captureInFlight = false
  }
}

function scheduleCaptureLoop() {
  if (!captureLoopRunning)
    return
  const el = video.value as (HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number }) | undefined
  if (el?.requestVideoFrameCallback) {
    el.requestVideoFrameCallback(() => {
      captureAndDecodeFrame()
      scheduleCaptureLoop()
    })
  }
  else {
    requestAnimationFrame(() => {
      captureAndDecodeFrame()
      scheduleCaptureLoop()
    })
  }
}

onMounted(() => {
  localStorage.removeItem('qrs-selected-camera')
  useEventListener(navigator.mediaDevices, 'devicechange', updateDevices)
  updateDevices()

  captureLoopRunning = true
  cameraQueue.run(async (isDisposed) => {
    await openCameraStream(preferredCamera.value)
    if (!isDisposed())
      scheduleCaptureLoop()
  })

  watch(preferredCamera, camera => cameraQueue.run(async () => openCameraStream(camera)))
  useIntervalFn(() => {
    updateCameraStatus()
  }, 250)
})

onUnmounted(() => {
  captureLoopRunning = false
  cameraQueue.dispose()
  stopCameraStream()
  decoderWorker.dispose()
})

useUnsavedChange(() => {
  if (k.value && !dataUrl.value) {
    return 'You have unfinished transmission, are you sure to leave?'
  }
})

function now() {
  return performance.now()
}
</script>

<template>
  <div items-left flex flex-col gap-4>
    <pre v-if="error" overflow-x-auto text-red v-text="error" />

    <Collapsable label="Cameras" :default="true">
      <div w-full flex flex-wrap gap-2 p2>
        <button
          v-for="(item, index) of cameras" :key="item.deviceId" :class="{
            'text-blue bg-blue/20': activeCamera === item.deviceId,
          }"
          px2 py1 text-sm shadow-sm
          border="~ gray/25 rounded-lg"
          @click="selectedCamera = item.deviceId"
        >
          <span i-carbon-camera mr-1 inline-block align-text-top />
          {{ item.label || `Camera ${index + 1}` }}
        </button>
      </div>
    </Collapsable>

    <Collapsable v-if="dataUrl" label="Result" :default="true">
      <div flex="~ col gap-2" relative>
        <div flex="~ col gap-2" p2>
          <div v-if="dataType === 'link'" :src="dataUrl" break-words text-wrap text-blue underline op80 hover:op100>
            <a :href="textContent" target="_blank" rel="noopener noreferrer">{{ textContent }}</a>
          </div>
          <img v-else-if="contentType?.startsWith('image/')" :src="dataUrl">
          <video v-else-if="contentType?.startsWith('video/')" controls autoplay muted>
            <source :src="dataUrl" :type="contentType">
          </video>
          <div v-else-if="contentType?.startsWith('text/')" :src="dataUrl" break-words text-wrap>
            {{ textContent }}
          </div>
        </div>
        <div sticky bottom-0 p4 shadow backdrop-blur-xl>
          <a
            v-if="dataType === 'file'"
            :href="dataUrl"
            :download="filename"
            class="block w-full rounded-md bg-white px2 py1 text-center text-sm dark:bg-neutral-8"
            border="~ gray/25 hover:gray:10" shadow="~ gray/25"
          >
            Download as file
          </a>
          <a
            v-else-if="dataType === 'link'"
            :href="textContent"
            target="_blank"
            rel="noopener noreferrer"
            class="block w-full rounded-md bg-white px2 py1 text-center text-sm dark:bg-neutral-8"
            border="~ gray/25 hover:gray:10" shadow="~ gray/25"
          >
            Open as link
          </a>
        </div>
      </div>
    </Collapsable>

    <!-- This is a progress bar that is not accurate but feels comfortable. -->
    <div v-if="k" relative h-4 rounded bg-black:75 text-white font-mono shadow>
      <div
        bg="green-400" border="~ green4 rounded" transition="all ease" absolute inset-y-0 h-full w-full duration-1000
        :style="{ maxWidth: `${(Math.min(1, decodedBlocks / k) * 100).toFixed(2)}%` }"
      />
    </div>

    <Camera
      :k="k"
      :fps="fps"
      :bytes="bytes"
      :received-bytes="receivedBytes"
      :current-bytes="currentBytesFormatted"
      :current-valid-bytes-speed="currentValidBytesSpeedFormatted"
      :camera-signal-status="cameraSignalStatus"
    >
      <video
        ref="video"
        :controls="false"
        autoplay muted playsinline h-full w-full rounded-lg
      />
    </Camera>

    <Collapsable label="Inspect">
      <div grid-cols="[150px_1fr]" font="mono!" :class="endTime ? 'text-green-500' : ''" grid gap-x-4 gap-y-2 overflow-x-auto whitespace-nowrap p2 text-sm>
        <span text-neutral-500>Filename</span>
        <span text-right md:text-left>{{ filename || '<unknown>' }}</span>
        <span text-neutral-500>Content-Type</span>
        <span text-right md:text-left>{{ contentType || '<unknown>' }}</span>
        <span text-neutral-500>Checksum</span>
        <span text-right md:text-left>{{ checksum }}</span>
        <span text-neutral-500>Indices</span>
        <span text-right md:text-left>{{ k }}</span>
        <span text-neutral-500>Decoded</span>
        <span text-right md:text-left>{{ decodedBlocks }}</span>
        <span text-neutral-500>Received blocks</span>
        <span text-right md:text-left>{{ receivedPackets }}</span>
        <span text-neutral-500>Expected bytes</span>
        <span text-right md:text-left>{{ bytesFormatted }}</span>
        <span text-neutral-500>Received bytes</span>
        <span text-right md:text-left>{{ receivedBytesFormatted }} ({{ bytes === 0 ? 0 : (receivedBytes / bytes * 100).toFixed(2) }}%)</span>
        <span text-neutral-500>Time elapsed</span>
        <span text-right md:text-left>{{ k === 0 ? 0 : (((endTime || now()) - startTime) / 1000).toFixed(2) }} s</span>
        <span text-neutral-500>Average bitrate</span>
        <span text-right md:text-left>{{ (receivedBytes / 1024 / ((endTime || now()) - startTime) * 1000).toFixed(2) }} Kbps</span>
      </div>
    </Collapsable>

    <Collapsable v-if="k">
      <template #label>
        <span>Packets</span>
        <span ml-2 text-neutral-400>({{ k }})</span>
      </template>
      <div flex="~ col gap-2" p2>
        <div flex="~ gap-0.4 wrap">
          <div
            v-for="x, idx of status"
            :key="idx"
            ref="dots"
            flex="~ items-center justify-center"
            h-4 w-4 overflow-hidden text-8px
            border="~ rounded"
            :class="x === 1 ? 'bg-green:100 border-green4!' : x > 1 ? 'bg-amber border-amber4 text-amber-900 dark:text-amber-200' : 'bg-gray:50 border-gray'"
          />
        </div>
      </div>
    </Collapsable>
  </div>
</template>

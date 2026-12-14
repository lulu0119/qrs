<script lang="ts" setup>
const fps = ref(60)

const throttledFps = useDebounce(fps, 500)
</script>

<template>
  <div px-4 pb-8 pt-2 space-y-4>
    <Scan :max-scans-per-second="throttledFps" />
    <div w-full inline-flex flex-row items-center>
      <span min-w-40>
        <span pr-2 text-zinc-400>Ideal scans</span>
        <span font-mono>{{ fps.toFixed(0) }}hz</span>
      </span>
      <InputSlide
        v-model="fps"
        :min="1"
        :max="120"
        smooth
        w-full flex-1
      />
    </div>
  </div>
</template>

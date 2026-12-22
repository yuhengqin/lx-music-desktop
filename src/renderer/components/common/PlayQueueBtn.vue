<template>
  <button
    data-queue-trigger :class="$style.queue" :aria-label="label" :aria-expanded="queueOpen" aria-controls="play-queue"
    @keydown.space.stop.prevent="toggle" @keydown.enter.stop.prevent="toggle" @click="toggle"
  >
    <svg width="100%" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M3 5h18M3 11h10M3 17h8" stroke="currentColor" stroke-linecap="round" stroke-width="1.9" />
      <path d="M15 10.5v10l7-5z" fill="currentColor" />
    </svg>
  </button>
</template>

<script setup>
import { computed } from '@common/utils/vueTools'
import { session } from '@renderer/store/heartMode/state'
import { queueOpen } from '@renderer/core/player/playQueue'
import { useI18n } from '@renderer/plugins/i18n'

const t = useI18n()
const label = computed(() => t(session.value ? 'heart_queue' : 'queue_title'))
const toggle = event => {
  if (event.repeat) return
  event.currentTarget.focus()
  queueOpen.value = !queueOpen.value
}
</script>

<style lang="less" module>
button.queue[data-queue-trigger] {
  flex: none;
  width: var(--playback-control-size, 1.5rem);
  min-height: var(--playback-control-size, 1.5rem);
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
  opacity: .65;
  display: flex;
  align-items: center;
  &:hover, &:focus-visible { opacity: 1; }
  &:focus-visible { outline: 2px solid var(--color-primary); }
  &[aria-expanded="true"] { opacity: 1; color: var(--color-primary); }
}
</style>

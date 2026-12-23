<template>
  <div ref="track" :class="[$style.progress, className]">
    <div :class="[$style.progressBar, $style.progressBar2, {[$style.barTransition]: isActiveTransition}]" :style="{ transform: `scaleX(${progress || 0})` }" @transitionend="handleTransitionEnd" />
    <div v-show="dragging" :class="[$style.progressBar, $style.progressBar3]" :style="{ transform: `scaleX(${target})` }" />
  </div>
  <div
    ref="mask" :class="$style.progressMask" data-seek-bar
    @pointerenter="enter" @pointermove="move" @pointerleave="leave"
    @pointerdown="start" @pointerup="commit" @pointercancel="cancel" @lostpointercapture="lostCapture"
  />
  <teleport v-if="previewAnchor && canSeek" to="#root">
    <div
      ref="tip" role="tooltip" :aria-hidden="!visible" :class="[$style.preview, { [$style.instant]: dragging }]"
      :style="{ '--x': x + 'px', '--y': y + 'px' }"
    >
      <span>{{ formatPlayTime2(targetTime) }} / {{ playProgress.maxPlayTimeStr }}</span>
    </div>
  </teleport>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'
import { playProgress } from '@renderer/store/player/playProgress'
import { musicInfo } from '@renderer/store/player/state'

const props = defineProps({
  className: { type: String, default: '' },
  progress: { type: Number, required: true },
  isActiveTransition: { type: Boolean, required: true },
  handleTransitionEnd: { type: Function, required: true },
  previewAnchor: { type: HTMLElement, default: null },
})
const emit = defineEmits(['preview-hover'])

const track = ref(null)
const mask = ref(null)
const tip = ref(null)
const canSeek = computed(() => Number.isFinite(playProgress.maxPlayTime) && playProgress.maxPlayTime > 0)
const target = ref(0)
const targetTime = computed(() => target.value * playProgress.maxPlayTime)
const x = ref(0)
const y = ref(0)
const visible = ref(false)
const pointerId = ref(null)
const dragging = computed(() => pointerId.value !== null)
let timer
let hoverX

// 气泡和实际跳转共用同一坐标，兼容迷你浮层的缩放和非整数宽度。
const locate = clientX => {
  const rect = track.value.getBoundingClientRect()
  if (!rect.width) return
  x.value = Math.min(rect.right, Math.max(rect.left, clientX))
  // 中间样式的按钮就在进度条上方，气泡要避开整组按钮。
  if (props.previewAnchor) y.value = Math.min(rect.top, props.previewAnchor.getBoundingClientRect().top)
  target.value = (x.value - rect.left) / rect.width
}

const enter = event => {
  if (!props.previewAnchor || !canSeek.value || event.buttons || event.pointerType === 'touch') return
  clearTimeout(timer)
  if (visible.value) {
    locate(event.clientX)
    return
  }
  hoverX = event.clientX
  timer = setTimeout(() => {
    locate(hoverX)
    visible.value = true
  }, 150)
}
const move = event => {
  if (dragging.value && event.pointerId !== pointerId.value) return
  if (dragging.value || visible.value) locate(event.clientX)
  else hoverX = event.clientX
}
const leave = () => {
  clearTimeout(timer)
  if (visible.value && !dragging.value) timer = setTimeout(() => { visible.value = false }, 100)
}

const start = event => {
  if (dragging.value || !event.isPrimary || event.button !== 0 || !canSeek.value) return
  clearTimeout(timer)
  mask.value.setPointerCapture(event.pointerId)
  pointerId.value = event.pointerId
  locate(event.clientX)
  visible.value = !!props.previewAnchor
}
const commit = event => {
  if (event.pointerId !== pointerId.value) return
  pointerId.value = null
  locate(event.clientX)
  window.app_event.setProgress(targetTime.value)
}
const cancel = () => {
  clearTimeout(timer)
  if (dragging.value && mask.value?.hasPointerCapture(pointerId.value)) mask.value.releasePointerCapture(pointerId.value)
  pointerId.value = null
  visible.value = false
}
const lostCapture = event => {
  if (event.pointerId === pointerId.value) cancel()
}
const resize = () => {
  if (dragging.value || !mask.value.matches(':hover')) cancel()
  else if (visible.value) locate(x.value)
}

watch(visible, (show, _, cleanup) => {
  if (!show) return
  const dismiss = event => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    cancel()
  }
  // 允许鼠标移入阅读，同时让点击穿透到下方的歌曲或控件。
  let overTip = false
  const hover = event => {
    if (dragging.value || !tip.value || (!overTip && event.target === mask.value)) return
    const rect = tip.value.getBoundingClientRect()
    const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
    if (overTip === inside) return
    overTip = inside
    if (inside) clearTimeout(timer)
    else if (event.target !== mask.value) leave()
    emit('preview-hover', inside)
  }
  document.addEventListener('keydown', dismiss, true)
  document.addEventListener('pointermove', hover, true)
  cleanup(() => {
    document.removeEventListener('keydown', dismiss, true)
    document.removeEventListener('pointermove', hover, true)
    if (overTip) emit('preview-hover', false)
  })
})
watch([canSeek, () => musicInfo.id, () => props.previewAnchor], cancel)
window.addEventListener('blur', cancel)
window.addEventListener('resize', resize)
onBeforeUnmount(() => {
  cancel()
  window.removeEventListener('blur', cancel)
  window.removeEventListener('resize', resize)
})
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.progress {
  width: 100%;
  height: 5px;
  overflow: hidden;
  transition: @transition-normal;
  transition-property: background-color;
  background-color: var(--color-primary-light-100-alpha-800);
  // background-color: #f5f5f5;
  position: relative;
  border-radius: 40px;
}
.progressMask {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  cursor: pointer;
  touch-action: none;
}
.preview {
  // 靠近窗口边缘时只平移气泡，箭头保持指向目标。
  --anchor: clamp(calc(100% + var(--x) - 100vw), 50%, var(--x));
  --inset: .25rem;
  :global(.transparent) & { --inset: .75rem; }
  position: fixed;
  z-index: 11;
  top: var(--y);
  left: var(--x);
  transform: translate(calc(0px - var(--anchor)), calc(-100% - .5rem));
  pointer-events: none;
  white-space: nowrap;
  padding: 0 var(--inset);
  font-size: @font-secondary;
  line-height: 1.25;
  font-variant-numeric: tabular-nums;
  color: var(--color-font);
  span {
    display: block;
    padding: 6px 10px;
    border-radius: @form-radius;
    background: var(--color-content-background);
  }
  filter: drop-shadow(0 1px 4px rgba(0, 0, 0, .2));
  opacity: 0;
  visibility: hidden;
  transition: opacity .1s ease, visibility 0s .1s;
  &[aria-hidden=false] { opacity: 1; visibility: visible; transition-delay: 0s; }
  &.instant { transition: none; }
  @media (prefers-reduced-motion: reduce) { transition: none; }
  &::after {
    content: '';
    position: absolute;
    top: calc(100% - 1px);
    left: 0;
    width: 100%;
    height: 6px;
    background: var(--color-content-background);
    --base: clamp(calc(var(--inset) + .5rem), var(--anchor), calc(100% - var(--inset) - .5rem));
    clip-path: polygon(calc(var(--base) - .375rem) 0, calc(var(--base) + .375rem) 0, var(--anchor) 100%);
  }
}
.progressBar {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 100%;
  transform-origin: 0;
}
.progressBar1 {
  background-color: var(--color-primary-light-100-alpha-600);
}

.progressBar2 {
  background-color: var(--color-primary-light-100-alpha-400);
  will-change: transform;
}

.progressBar3 {
  background-color: var(--color-primary-light-100-alpha-200);
  box-shadow: 0 0 2px rgba(0, 0, 0, 0.3);
  opacity: 0.5;
}

.barTransition {
  transition-property: transform;
  transition-timing-function: ease-out;
  transition-duration: 0.2s;
}

</style>

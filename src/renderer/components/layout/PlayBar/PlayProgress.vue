<template>
  <div ref="transport" :class="$style.transport" @mouseenter="enter" @mouseleave="leave">
    <slot />
    <div
      v-if="mode === 'mini'" :class="$style.content" role="button" tabindex="0" :aria-expanded="visible"
      @click.stop="schedule(!visible)" @mouseenter="schedule(true)"
      @keydown.space.stop.prevent="schedule(!visible)" @keyup.space.stop @keydown.enter.stop.prevent="schedule(!visible)"
      @keydown.esc.stop="schedule(false)" @keydown.tab="schedule(false)"
    >
      <div :class="$style.timeContent">
        <span>{{ nowPlayTimeStr }}</span>
        <span>/</span>
        <span>{{ maxPlayTimeStr }}</span>
        <div :class="$style.progress">
          <div :class="[$style.progressBar, {[$style.barTransition]: isActiveTransition}]" :style="{ transform: `scaleX(${progress || 0})` }" @transitionend="handleTransitionEnd" />
        </div>
      </div>
      <base-popup v-model:visible="visible" :btn-el="transport" @mouseenter="enter" @mouseleave="leave" @transitionend="handleTranEnd">
        <div :class="$style.popupProgress">
          <common-progress-bar
            v-if="visibleProgress" :preview-anchor="visible ? transport : null" :progress="progress" :handle-transition-end="handleTransitionEnd"
            :is-active-transition="isActiveTransition" @preview-hover="hoverPreview"
          />
        </div>
      </base-popup>
    </div>
    <div v-else :class="[$style.timeContent, mode === 'full' ? $style.full : $style.middle]">
      <span>{{ nowPlayTimeStr }}</span>
      <span v-if="mode === 'full'">/</span>
      <div :class="$style.track">
        <common-progress-bar
          v-if="!isShowPlayerDetail" :preview-anchor="transport" :class-name="$style.bar" :progress="progress"
          :handle-transition-end="handleTransitionEnd" :is-active-transition="isActiveTransition"
        />
      </div>
      <span>{{ maxPlayTimeStr }}</span>
    </div>
  </div>
</template>

<script setup>
import { onBeforeUnmount, ref } from '@common/utils/vueTools'
import usePlayProgress from '@renderer/utils/compositions/usePlayProgress'
import { isShowPlayerDetail } from '@renderer/store/player/state'

defineProps({ mode: { type: String, required: true } })
const transport = ref(null)
const visible = ref(false)
const visibleProgress = ref(false)
const { nowPlayTimeStr, maxPlayTimeStr, progress, isActiveTransition, handleTransitionEnd } = usePlayProgress()

let timeout = null
const cancelTimer = () => {
  if (timeout) clearTimeout(timeout)
  timeout = null
}
const schedule = (show) => {
  cancelTimer()
  if (visible.value === show) return
  timeout = setTimeout(() => {
    timeout = null
    visible.value = show
    if (show) visibleProgress.value = true
  }, 100)
}
let overPlayer = false
let overPreview = false
const enter = () => {
  overPlayer = true
  if (visible.value) cancelTimer()
}
const leave = () => {
  overPlayer = false
  if (!overPreview) schedule(false)
}
const hoverPreview = hover => {
  overPreview = hover
  if (hover) cancelTimer()
  else if (!overPlayer) schedule(false)
}
const handleTranEnd = () => {
  if (!visible.value) visibleProgress.value = false
}
onBeforeUnmount(cancelTimer)
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.transport {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.timeContent {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--color-caption);
  font-size: @font-secondary;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.full .track {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  padding-bottom: 6px;
  .bar { height: 3px; border-radius: 0; }
}
.middle {
  width: 100%;
  gap: 8px;
  .track { position: relative; flex: auto; padding: 7px 0; }
  .bar { height: 4px; }
}

.content {
  position: relative;
  padding-bottom: 4px;
  cursor: pointer;
  &:hover .progress { opacity: 1; }
  &:focus-visible { outline: 2px solid var(--color-accent-text); }
}
.progress {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 100%;
  height: 2px;
  opacity: .8;
  overflow: hidden;
  transition: opacity @transition-fast;
  background-color: var(--color-primary-light-100-alpha-800);

  .progressBar {
    height: 100%;
    background-color: var(--color-primary);
    transform-origin: 0;
  }

  .barTransition {
    transition-property: transform;
    transition-timing-function: ease-out;
    transition-duration: 0.2s;
  }
}

.popupProgress {
  position: relative;
  width: 300px;
  height: 15px;
  box-sizing: border-box;
  padding: 5px 0;
  margin: 0 5px;
}


</style>

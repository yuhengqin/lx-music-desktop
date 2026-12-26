<template>
  <span v-if="playbackRate !== 1" :class="$style.rate">{{ playbackRate }}×</span>
  <button
    ref="trigger" type="button" :class="toolClass" :aria-label="$t('player__more')" :aria-expanded="visible" aria-controls="detail-tools"
    @click.stop="visible ? close() : open()" @keydown.down.stop.prevent="open" @keydown.esc="escape"
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle v-for="x in [4, 12, 20]" :key="x" :cx="x" cy="12" r="2" fill="currentColor" />
    </svg>
  </button>
  <base-popup v-model:visible="visible" :btn-el="trigger">
    <div
      id="detail-tools" ref="panel" :class="$style.panel" role="group" :aria-label="$t('player__more')"
      @keydown.esc="escape" @keydown.stop @keyup.stop @focusout="leave"
    >
      <button type="button" :class="$style.action" :aria-pressed="isShowLrcSelectContent" @click="toggleLyrics">
        <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-text" /></svg>
        {{ $t('lyric__select') }}
      </button>
      <button type="button" :class="$style.action" :aria-pressed="appSetting['player.audioVisualization']" @click="toggleVisualization">
        <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-audio-wave" /></svg>
        {{ $t('audio_visualization') }}
        <span :class="$style.badge">{{ $t('player__experimental') }}</span>
      </button>
      <common-sound-effect-btn :class="$style.action" @click="close">
        <span :class="$style.badge">{{ $t('player__experimental') }}</span>
      </common-sound-effect-btn>
      <div :class="$style.speed">
        <div :class="$style.row">
          <div>
            <label id="detail-rate-label" for="detail-rate">{{ $t('player__playback_rate') }}</label>
            <output for="detail-rate">{{ playbackRate.toFixed(2) }}×</output>
          </div>
          <base-btn min @click="setRate(1)">{{ $t('player__playback_rate_reset_btn') }}</base-btn>
        </div>
        <input
          id="detail-rate" :class="$style.slider" type="range" min="50" max="200" step="1" :value="Math.round(playbackRate * 100)"
          :style="{ '--played': (playbackRate - 0.5) / 1.5 * 100 + '%' }"
          :aria-valuetext="playbackRate.toFixed(2) + '×'" @input="handleRateInput"
        >
        <div :class="$style.ticks" role="group" aria-labelledby="detail-rate-label">
          <button
            v-for="{ rate, label } in ratePresets" :key="rate" type="button" :class="{ [$style.normal]: rate === 1 }"
            :aria-label="label + '×'" :aria-pressed="playbackRate === rate" @click="setRate(rate)"
          >
            {{ label }}
          </button>
        </div>
        <base-checkbox
          id="player__playback_preserves_pitch" :model-value="appSetting['player.preservesPitch']"
          :label="$t('player__playback_preserves_pitch')" @update:model-value="updateSetting({ 'player.preservesPitch': $event })"
        />
      </div>
    </div>
  </base-popup>
</template>

<script setup>
import { nextTick, ref } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { usePopupEscape } from '@renderer/utils/compositions/usePopupEscape'
import { dialog } from '@renderer/plugins/Dialog'
import { canAudioContextSetSinkId } from '@renderer/plugins/player'
import { isShowLrcSelectContent } from '@renderer/store/player/state'
import { setShowPlayLrcSelectContentLrc } from '@renderer/store/player/action'
import { playbackRate } from '@renderer/store/player/playbackRate'
import { resetOutputForLegacyAudio } from '@renderer/core/useApp/usePlayer/useMediaDevice'
import { appSetting, setEnableAudioVisualization, updateSetting } from '@renderer/store/setting'

defineProps({ toolClass: { type: String, required: true } })
const ratePresets = ['0.5', '0.75', '1.0', '1.25', '1.5', '1.75', '2.0'].map(label => ({ label, rate: Number(label) }))
const t = useI18n()
const trigger = ref(null)
const panel = ref(null)
const visible = ref(false)

const open = async() => {
  visible.value = true
  await nextTick()
  panel.value.querySelector('button').focus({ preventScroll: true })
}
const close = () => {
  visible.value = false
  trigger.value.focus({ preventScroll: true })
}
usePopupEscape(visible, close)
const escape = event => {
  if (!visible.value) return
  event.stopPropagation()
  event.preventDefault()
  close()
}
const leave = event => {
  if (event.relatedTarget && event.relatedTarget !== trigger.value && !panel.value.contains(event.relatedTarget)) visible.value = false
}
const setRate = rate => {
  window.app_event.setPlaybackRate(rate)
}
/** @param {Event} event */
const handleRateInput = event => {
  if (event.currentTarget instanceof HTMLInputElement) setRate(event.currentTarget.valueAsNumber / 100)
}
const toggleLyrics = () => {
  close()
  setShowPlayLrcSelectContentLrc(!isShowLrcSelectContent.value)
}
const toggleVisualization = async() => {
  close()
  const enable = !appSetting['player.audioVisualization']
  if (enable && appSetting['player.mediaDeviceId'] !== 'default' && !canAudioContextSetSinkId()) {
    const confirm = await dialog.confirm({
      message: t('setting__player_audio_visualization_tip'),
      cancelButtonText: t('cancel_button_text'),
      confirmButtonText: t('confirm_button_text'),
    })
    if (!confirm || !await resetOutputForLegacyAudio()) return
  }
  setEnableAudioVisualization(enable)
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.rate {
  order: -1;
  font-size: @font-secondary;
  font-variant-numeric: tabular-nums;
  color: var(--color-accent-text);
  @media (width < 1000px) { display: none; }
}
.panel {
  width: 282px;
  font-size: @font-body;
  color: var(--color-control);
  :focus-visible { outline: 2px solid var(--color-accent-text); outline-offset: -2px; }
}
.action {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: auto 1fr auto 0.875rem;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  text-align: left;
  font-size: inherit;
  line-height: 1.4;
  border: none;
  border-radius: @form-radius;
  background: transparent;
  color: inherit;
  cursor: pointer;
  svg { width: 18px; height: 18px; }
  &:hover { background-color: var(--color-primary-background-hover); }
  &[aria-pressed=true] {
    color: var(--color-accent-text);
    &::after {
      content: '';
      grid-column: 4;
      width: 5px;
      height: 10px;
      margin: 0 4px 3px auto;
      border: solid currentColor;
      border-width: 0 2px 2px 0;
      transform: rotate(45deg);
    }
  }
}
.badge {
  font-size: @font-tag;
  padding: 1px 5px;
  border-radius: @radius-border;
  color: var(--color-song-meta);
  background: color-mix(in srgb, var(--color-control) 8%, var(--color-content-background));
}
.speed {
  margin-top: 6px;
  padding: 10px 10px 6px;
  border-top: 1px solid var(--color-primary-alpha-800);
  font-variant-numeric: tabular-nums;
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  output { margin-left: 6px; }
}
@thumb-size: 12px;
@tick-width: 40px;
.slider {
  display: block;
  margin: 5px 0 0;
  width: 100%;
  height: 24px;
  cursor: pointer;
  appearance: none;
  background: transparent;
  &::-webkit-slider-runnable-track {
    height: 4px;
    border-radius: 2px;
    background: linear-gradient(to right, var(--color-primary) var(--played), var(--color-primary-alpha-800) var(--played));
  }
  &::-webkit-slider-thumb {
    appearance: none;
    height: @thumb-size;
    width: @thumb-size;
    margin-top: -4px;
    border-radius: 50%;
    background: var(--color-primary);
  }
}
.ticks {
  display: flex;
  justify-content: space-between;
  // 首尾刻度对准滑块圆心，整块数字区域都可点击。
  margin: 0 ((@thumb-size - @tick-width) / 2) 7px;
  button {
    position: relative;
    width: @tick-width;
    height: 32px;
    padding: 9px 0 0;
    border: none;
    border-radius: @form-radius;
    background: transparent;
    color: var(--color-song-meta);
    font-size: @font-caption;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
    &::before {
      content: '';
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
      top: 0;
      width: 1px;
      height: 5px;
      background: var(--color-font-label);
    }
    &.normal::before { width: 2px; height: 8px; background: var(--color-control); }
    &:hover { background: var(--color-primary-background-hover); }
    &:active { background: var(--color-primary-background-active); }
    &[aria-pressed=true] {
      font-weight: 600;
      color: var(--color-accent-text);
      &::before { background: currentColor; }
    }
  }
}
</style>

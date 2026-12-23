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
      </button>
      <common-sound-effect-btn :class="$style.action" @click="close" />
      <div :class="$style.speed">
        <div :class="$style.row">
          <label for="detail-rate">{{ $t('player__playback_rate') }}{{ playbackRate.toFixed(2) }}×</label>
          <base-btn min @click="setRate(1)">{{ $t('player__playback_rate_reset_btn') }}</base-btn>
        </div>
        <input
          id="detail-rate" :class="$style.slider" type="range" min="50" max="200" step="1" :value="Math.round(playbackRate * 100)"
          :style="{ '--played': (playbackRate - 0.5) / 1.5 * 100 + '%' }"
          :aria-valuetext="playbackRate + '×'" @input="setRate($event.target.valueAsNumber / 100)"
        >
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
import { dialog } from '@renderer/plugins/Dialog'
import { setMediaDeviceId } from '@renderer/plugins/player'
import { isShowLrcSelectContent } from '@renderer/store/player/state'
import { setShowPlayLrcSelectContentLrc } from '@renderer/store/player/action'
import { playbackRate } from '@renderer/store/player/playbackRate'
import { appSetting, saveMediaDeviceId, setEnableAudioVisualization, updateSetting } from '@renderer/store/setting'

defineProps({ toolClass: { type: String, required: true } })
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
const toggleLyrics = () => {
  close()
  setShowPlayLrcSelectContentLrc(!isShowLrcSelectContent.value)
}
const toggleVisualization = async() => {
  close()
  const enable = !appSetting['player.audioVisualization']
  if (enable && appSetting['player.mediaDeviceId'] !== 'default') {
    const confirm = await dialog.confirm({
      message: t('setting__player_audio_visualization_tip'),
      cancelButtonText: t('cancel_button_text'),
      confirmButtonText: t('confirm_button_text'),
    })
    if (!confirm) return
    try {
      await setMediaDeviceId('default')
    } catch {
      void dialog(t('media_device__output_failed'))
      return
    }
    saveMediaDeviceId('default')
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
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  text-align: left;
  line-height: 1.4;
  border: none;
  border-radius: @form-radius;
  background: transparent;
  color: inherit;
  cursor: pointer;
  svg { flex: none; width: 18px; height: 18px; }
  &:hover { background-color: var(--color-primary-background-hover); }
  &[aria-pressed=true] {
    color: var(--color-accent-text);
    &::after {
      content: '';
      flex: none;
      width: 5px;
      height: 10px;
      margin: 0 4px 3px auto;
      border: solid currentColor;
      border-width: 0 2px 2px 0;
      transform: rotate(45deg);
    }
  }
}
.speed {
  margin-top: 6px;
  padding: 10px 10px 6px;
  border-top: 1px solid var(--color-primary-alpha-800);
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }
}
.slider {
  display: block;
  margin: 5px 0 10px;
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
    height: 12px;
    width: 12px;
    margin-top: -4px;
    border-radius: 50%;
    background: var(--color-primary);
  }
}
</style>

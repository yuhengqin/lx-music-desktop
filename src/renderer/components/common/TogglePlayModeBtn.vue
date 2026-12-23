<template>
  <material-popup-btn ref="btn_ref" :class="$style.btnContent">
    <button
      ref="trigger" :class="[$style.btn, { [$style.heart]: session }]" :aria-label="label" :aria-expanded="!!btn_ref?.visible"
      @keydown.enter.stop.prevent="open" @keydown.space.stop.prevent="open" @keydown.down.stop.prevent="open" @keydown.esc="escape"
    >
      <svg v-if="session" viewBox="0 0 24 24" width="100%" aria-hidden="true"><use xlink:href="#icon-heart-mode" /></svg>
      <svg
        v-else-if="appSetting['player.togglePlayMethod'] == 'listLoop'"
        version="1.1"
        xmlns="http://www.w3.org/2000/svg"
        xlink="http://www.w3.org/1999/xlink"
        height="80%" viewBox="0 0 24 24" space="preserve"
      >
        <use xlink:href="#icon-list-loop" />
      </svg>
      <svg
        v-else-if="appSetting['player.togglePlayMethod'] == 'random'"
        version="1.1"
        xmlns="http://www.w3.org/2000/svg"
        xlink="http://www.w3.org/1999/xlink"
        width="100%" viewBox="0 0 24 24" space="preserve"
      >
        <use xlink:href="#icon-list-random" />
      </svg>
      <svg
        v-else-if="appSetting['player.togglePlayMethod'] == 'list'"
        version="1.1"
        xmlns="http://www.w3.org/2000/svg"
        xlink="http://www.w3.org/1999/xlink"
        width="100%" viewBox="0 0 32 32" space="preserve"
      >
        <use xlink:href="#icon-list-order" />
      </svg>
      <svg
        v-else-if="appSetting['player.togglePlayMethod'] == 'singleLoop'"
        version="1.1"
        xmlns="http://www.w3.org/2000/svg"
        xlink="http://www.w3.org/1999/xlink"
        width="100%" viewBox="0 0 24 24" space="preserve"
      >
        <use xlink:href="#icon-single-loop" />
      </svg>
      <svg v-else version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 32 32" space="preserve">
        <use xlink:href="#icon-single" />
      </svg>
    </button>
    <template #content>
      <div ref="popup" data-play-mode-menu :class="$style.popup" @keydown.esc.stop.prevent="hide" @focusout="leave">
        <div :class="$style.setting">
          <button :class="$style.btn" :aria-label="$t('player__play_toggle_mode_list_loop')" data-tip @click="toggleMode('listLoop')">
            <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" height="100%" viewBox="0 0 24 24" space="preserve">
              <use xlink:href="#icon-list-loop" />
            </svg>
          </button>
          <button :class="$style.btn" :aria-label="$t('player__play_toggle_mode_random')" data-tip @click="toggleMode('random')">
            <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 24 24" space="preserve">
              <use xlink:href="#icon-list-random" />
            </svg>
          </button>
          <button :class="$style.btn" :aria-label="$t('player__play_toggle_mode_list')" data-tip @click="toggleMode('list')">
            <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 32 32" space="preserve">
              <use xlink:href="#icon-list-order" />
            </svg>
          </button>
          <button :class="$style.btn" :aria-label="$t('player__play_toggle_mode_single_loop')" data-tip @click="toggleMode('singleLoop')">
            <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 24 24" space="preserve">
              <use xlink:href="#icon-single-loop" />
            </svg>
          </button>
          <button :class="$style.btn" :aria-label="$t('player__play_toggle_mode_off')" data-tip @click="toggleMode('none')">
            <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 32 32" space="preserve">
              <use xlink:href="#icon-single" />
            </svg>
          </button>
        </div>
        <template v-if="session">
          <div :class="$style.remaining">{{ label }}</div>
          <button :class="$style.entry" @click="exit">{{ $t('heart_exit') }}</button>
        </template>
        <button v-else-if="preparing" :class="$style.entry" @click="exit">{{ $t('heart_cancel') }}</button>
        <button v-else :class="$style.entry" :aria-description="$t('heart_preference')" @click="start">
          <svg viewBox="0 0 24 24" width="18" aria-hidden="true"><use xlink:href="#icon-heart-mode" /></svg>
          {{ $t('heart_mode') }}
        </button>
        <p v-if="preparing" role="status">{{ $t('heart_preparing') }}</p>
      </div>
    </template>
  </material-popup-btn>
</template>

<script setup>
import { ref, computed, nextTick } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import useNextTogglePlay from '@renderer/utils/compositions/useNextTogglePlay'

import { useI18n } from '@renderer/plugins/i18n'
import { session, preparing } from '@renderer/store/heartMode/state'
import { remaining } from '@renderer/core/player/heartQueue'
import { startHeart, exitHeart, allowed } from '@renderer/core/player/heartMode'

const t = useI18n()
const btn_ref = ref(null)
const trigger = ref(null)
const popup = ref(null)
const label = computed(() => session.value
  ? t('heart_mode') + ' · ' + t('heart_remaining', { count: remaining(session.value, allowed) })
  : preparing.value ? t('heart_preparing') : nextTogglePlayName.value)
const open = () => {
  btn_ref.value.show()
  void nextTick(() => popup.value.querySelector('button').focus())
}
const hide = () => {
  btn_ref.value.hide()
  trigger.value.focus()
}
const escape = event => {
  if (!btn_ref.value.visible) return
  event.stopPropagation()
  event.preventDefault()
  hide()
}
const leave = event => {
  if (event.relatedTarget && !popup.value.contains(event.relatedTarget)) btn_ref.value.hide()
}
const exit = () => {
  hide()
  exitHeart()
}
const start = () => {
  hide()
  void startHeart()
}

const {
  nextTogglePlayName,
  toggleNextPlayMode,
} = useNextTogglePlay()

const toggleMode = (mode) => {
  hide()
  toggleNextPlayMode(mode)
}

</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.btnContent {
  flex: none;
  height: 100%;
}

.btn {
  position: relative;
  // color: var(--color-button-font);
  justify-content: center;
  align-items: center;
  transition: color @transition-normal;
  cursor: pointer;
  background-color: transparent;
  border: none;
  width: 24px;
  display: flex;
  flex-flow: column nowrap;
  padding: 0;

  svg {
    transition: opacity @transition-fast;
    opacity: .6;
    filter: drop-shadow(0 0 1px rgba(0, 0, 0, 0.2));
  }
  &:hover {
    svg {
      opacity: .9;
    }
  }
  &:active {
    svg {
      opacity: 1;
    }
  }
}

.btnContent .btn.heart {
  color: var(--color-primary);
  svg { opacity: 1; }
}
.popup {
  color: var(--color-font);
  text-align: center;
  font-size: 13px;
  button:focus-visible { outline: 2px solid var(--color-primary); }
}
.remaining {
  padding: 4px 0;
  color: var(--color-caption);
  font-variant-numeric: tabular-nums;
}
.entry {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  background: transparent;
  border: 0;
  color: inherit;
  width: 100%;
  min-height: 30px;
  border-radius: 4px;
  cursor: pointer;
  &:hover { background-color: var(--color-primary-alpha-900); }
  svg { color: var(--color-primary); }
}
.setting {
  padding-bottom: 6px;
  margin-bottom: 5px;
  border-bottom: 1px solid var(--color-primary-alpha-800);
  .btn { color: inherit; height: 24px; }
  display: flex;
  flex-flow: row nowrap;
  font-size: 14px;
  gap: 10px;
}


</style>

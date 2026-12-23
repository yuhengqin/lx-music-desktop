<template>
  <header
    :class="[$style.header, { [$style.fullscreen]: isFullscreen }]"
    @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop
  >
    <div v-if="left && !isFullscreen" :class="$style.windowButtons">
      <LeftControls />
    </div>
    <button
      ref="collapse" type="button" :class="$style.collapse" :aria-label="$t('player__hide_detail_tip')"
      aria-keyshortcuts="Escape" @click="setShowPlayerDetail(false)"
    >
      <svg viewBox="0 0 30.727 30.727" aria-hidden="true"><use xlink:href="#icon-window-hide" /></svg>
    </button>
    <button v-if="isFullscreen" type="button" :class="$style.exit" :aria-label="$t('fullscreen_exit')" @click="setFullScreen(false)">
      <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-fullscreen-exit" /></svg>
    </button>
    <RightControls v-else-if="!left" />
  </header>
</template>

<script setup>
import { computed, onMounted, ref } from '@common/utils/vueTools'
import { isFullscreen } from '@renderer/store'
import { setShowPlayerDetail } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { setFullScreen } from '@renderer/utils/ipc'
import LeftControls from '../Aside/ControlBtns.vue'
import RightControls from '../Toolbar/ControlBtns.vue'

const left = computed(() => appSetting['common.controlBtnPosition'] === 'left')
const collapse = ref(null)
onMounted(() => {
  if (document.activeElement?.matches(':focus-visible')) collapse.value.focus({ preventScroll: true })
})
</script>

<style lang="less" module>
.header {
  display: flex;
  flex: 0 0 var(--toolbar-height);
  align-items: center;
  padding-left: var(--page-inset);
  -webkit-app-region: drag;
  &.fullscreen { -webkit-app-region: no-drag; }
}
.windowButtons {
  width: var(--rail-size);
  margin-left: calc(-1 * var(--page-inset));
  margin-right: 4px;
}
.collapse, .exit {
  -webkit-app-region: no-drag;
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  background: transparent;
  color: var(--color-control);
  svg { width: 18px; height: 18px; }
  &:hover { background: var(--color-primary-alpha-900); }
  &:active { background: var(--color-primary-alpha-800); }
  &:focus-visible { outline: 2px solid var(--color-accent-text); outline-offset: 1px; }
}
.collapse {
  margin-right: auto;
  color: color-mix(in srgb, var(--color-font) 80%, var(--color-btn-hide));
  &:hover { background: color-mix(in srgb, var(--color-btn-hide) 16%, transparent); }
}
.exit {
  margin-right: var(--page-inset);
  svg { width: 24px; height: 24px; }
}
</style>

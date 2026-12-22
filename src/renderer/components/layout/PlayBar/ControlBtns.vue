<template>
  <div :class="$style.controlBtn">
    <common-netease-like-btn :music="playMusicInfo.musicInfo" />
    <button :class="$style.titleBtn" :aria-label="$t('list__collect')" @click="addMusicTo">
      <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="90%" viewBox="0 0 24 24" aria-hidden="true" space="preserve">
        <use xlink:href="#icon-collect" />
      </svg>
    </button>
    <button :class="$style.titleBtn" :aria-label="toggleDesktopLyricBtnTitle" @click="toggleDesktopLyric" @contextmenu="toggleLockDesktopLyric">
      <svg v-show="appSetting['desktopLyric.enable']" version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" height="100%" viewBox="0 0 512 512" space="preserve">
        <use xlink:href="#icon-desktop-lyric-on" />
      </svg>
      <svg v-show="!appSetting['desktopLyric.enable']" version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" height="100%" viewBox="0 0 512 512" space="preserve">
        <use xlink:href="#icon-desktop-lyric-off" />
      </svg>
    </button>
    <common-volume-btn />
    <common-toggle-play-mode-btn />
    <common-play-queue-btn />
    <common-list-add-modal v-model:show="isShowAddMusicTo" :music-info="playMusicInfo.musicInfo" />
  </div>
</template>

<script>
import { ref } from '@common/utils/vueTools'
import useToggleDesktopLyric from '@renderer/utils/compositions/useToggleDesktopLyric'
import { musicInfo, playMusicInfo } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'

export default {
  setup() {
    const isShowAddMusicTo = ref(false)
    const {
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
    } = useToggleDesktopLyric()
    const addMusicTo = () => {
      if (!musicInfo.id) return
      isShowAddMusicTo.value = true
    }
    return {
      appSetting,
      isShowAddMusicTo,
      toggleDesktopLyricBtnTitle,
      toggleDesktopLyric,
      toggleLockDesktopLyric,
      addMusicTo,
      playMusicInfo,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.controlBtn {
  --playback-control-size: 2rem;
  flex: none;
  display: flex;
  align-items: center;
  padding: 0 12px;
  gap: 4px;

  > button, > div > button {
    width: var(--playback-control-size);
    height: var(--playback-control-size);
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    svg { width: 20px; height: 20px; }
    &:focus-visible { outline: 2px solid currentColor; }
  }

  > div > button, > button[data-queue-trigger] { color: var(--color-button-font); }

  @media (width < 1000px) {
    gap: 0;
    padding: 0 6px;
  }
}

.titleBtn {
  background: transparent;
  border: none;
  color: var(--color-button-font);
  cursor: pointer;
  opacity: .7;
  transition: color @transition-fast, opacity @transition-fast;
  svg { filter: drop-shadow(0 0 1px rgba(0, 0, 0, .2)); }
  &:hover, &:focus-visible { opacity: 1; }
  &:active { opacity: .6; }
}
</style>

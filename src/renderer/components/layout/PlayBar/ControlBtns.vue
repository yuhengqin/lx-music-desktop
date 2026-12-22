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
    <common-volume-btn :class="$style.volume" />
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
  --playback-control-size: clamp(28px, 2rem, 34px);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  .volume { margin-left: 8px; }

  > button, > div > button {
    width: var(--playback-control-size);
    height: var(--playback-control-size);
    padding: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    svg { width: 20px; height: 20px; opacity: 1; filter: none; }
  }

  > div > button:not([data-tip]), > button[data-queue-trigger], .titleBtn {
    color: var(--color-control);
    opacity: 1;
    &:hover, &:focus-visible, &[aria-expanded=true] { color: var(--color-accent-text); }
    &:active { opacity: .7; }
  }

  @media (width < 1000px) {
    gap: 2px;
    .volume { margin-left: 4px; }
  }
}

.titleBtn {
  background: transparent;
  border: none;
  cursor: pointer;
  transition: color @transition-fast;
}
</style>

<template>
  <div :class="$style.player" :data-progress="progressStyle">
    <div :class="$style.track" @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop>
      <button type="button" :class="$style.picContent" :disabled="!playMusicInfo.musicInfo" :aria-label="$t('player__pic_tip')" @contextmenu="handleToMusicLocation" @click="showPlayerDetail">
        <img v-if="musicInfo.pic" :src="musicInfo.pic" alt="" decoding="async" @error="setMusicInfo({ pic: null })">
        <span v-else :class="$style.emptyPic">L<span>X</span></span>
      </button>
      <div :class="$style.infoContent">
        <button type="button" :class="$style.title" :disabled="!title" :aria-label="title + $t('copy_tip')" @click="clipboardWriteText(title)">
          {{ musicInfo.name }}
        </button>
        <div :class="$style.status">
          <span v-if="musicInfo.singer">{{ musicInfo.singer }}</span>
          <span v-if="statusText && statusText !== musicInfo.singer">{{ statusText }}</span>
        </div>
      </div>
    </div>
    <PlayProgress :key="progressStyle" :mode="progressStyle">
      <div :class="$style.playBtnContent">
        <button type="button" :class="$style.playBtn" :aria-label="$t('player__prev')" @click="playPrev()">
          <svg viewBox="0 0 1024 1024" aria-hidden="true"><use xlink:href="#icon-prevMusic" /></svg>
        </button>
        <button type="button" :class="[$style.playBtn, $style.toggle]" :aria-label="isPlay ? $t('player__pause') : $t('player__play')" @click="togglePlay">
          <svg viewBox="0 0 1024 1024" aria-hidden="true"><use :xlink:href="isPlay ? '#icon-pause' : '#icon-play'" /></svg>
        </button>
        <button type="button" :class="$style.playBtn" :aria-label="$t('player__next')" @click="playNext()">
          <svg viewBox="0 0 1024 1024" aria-hidden="true"><use xlink:href="#icon-nextMusic" /></svg>
        </button>
      </div>
    </PlayProgress>
    <ControlBtns />
  </div>
</template>

<script setup>
import { computed } from '@common/utils/vueTools'
import { useRouter } from '@common/utils/vueRouter'
import { clipboardWriteText } from '@common/utils/electron'
import { LIST_IDS } from '@common/constants'
import { statusText, musicInfo, isPlay, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { setMusicInfo, setShowPlayerDetail } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { togglePlay, playNext, playPrev } from '@renderer/core/player'
import { formatMusicName } from '@renderer/utils'
import ControlBtns from './ControlBtns.vue'
import PlayProgress from './PlayProgress.vue'

const router = useRouter()
const progressStyle = computed(() => appSetting['common.playBarProgressStyle'])
const title = computed(() => musicInfo.name
  ? formatMusicName(appSetting['download.fileName'], musicInfo.name, musicInfo.singer)
  : '')

const showPlayerDetail = () => {
  if (playMusicInfo.musicInfo) setShowPlayerDetail(true)
}

const handleToMusicLocation = () => {
  const { listId, musicInfo } = playMusicInfo
  if (!listId || listId == LIST_IDS.DOWNLOAD || !musicInfo || playInfo.playIndex == -1) return
  void router.push({ path: '/list', query: { id: listId, scrollIndex: playInfo.playIndex } })
}
</script>

<style lang="less" module>
@import './playBar.less';
</style>

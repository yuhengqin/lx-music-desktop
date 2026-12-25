<template>
  <div
    :class="[$style.player, { [$style.detail]: detail }]" :data-progress="progressStyle"
    @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop
  >
    <div :class="$style.track">
      <template v-if="!detail">
        <button type="button" data-detail-trigger :class="$style.picContent" :disabled="!playMusicInfo.musicInfo" :aria-label="$t('player__pic_tip')" @contextmenu="handleToMusicLocation" @click="showPlayerDetail">
          <img v-if="musicInfo.pic" :src="musicInfo.pic" alt="" decoding="async" @error="setMusicInfo({ pic: null })">
          <span v-else :class="$style.emptyPic">L<span>X</span></span>
          <span v-if="playMusicInfo.musicInfo" :class="$style.expand" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 4h6v6m0-6-6 6M10 20H4v-6m0 6 6-6" />
            </svg>
          </span>
        </button>
        <div :class="$style.infoContent">
          <button type="button" :class="$style.title" :disabled="!title" :aria-label="title + $t('copy_tip')" @click="clipboardWriteText(title)">
            {{ musicInfo.name }}
          </button>
          <div :class="$style.status">
            <span v-if="musicInfo.singer">{{ musicInfo.singer }}</span>
            <span v-if="statusText && statusText !== musicInfo.singer" :class="$style.statusText">{{ statusText }}</span>
          </div>
        </div>
      </template>
      <button
        v-else type="button" :class="$style.collapse" :aria-label="$t('player__hide_detail_tip')"
        aria-keyshortcuts="Escape" @click="setShowPlayerDetail(false)"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M14 4v6h6m-6 0 6-6M4 14h6v6m0-6-6 6" />
        </svg>
      </button>
      <div :class="$style.actions">
        <common-netease-like-btn :music="playMusicInfo.musicInfo" />
        <button v-if="musicInfo.id" type="button" :class="$style.tool" :aria-label="$t('list__collect')" @click="isShowAddMusicTo = true">
          <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-collect" /></svg>
        </button>
        <slot name="actions" :tool-class="$style.tool" />
      </div>
    </div>
    <PlayProgress :key="progressStyle" v-slot="{ closeMini }" :mode="progressStyle" :detail="detail">
      <div :class="$style.playBtnContent">
        <common-toggle-play-mode-btn :class="$style.popupBtn" @mouseenter="closeMini" @focusin="closeMini" />
        <button type="button" :class="$style.playBtn" :aria-label="$t('player__prev')" @click="playPrev()">
          <svg viewBox="0 0 1024 1024" aria-hidden="true"><use xlink:href="#icon-prevMusic" /></svg>
        </button>
        <button type="button" :class="[$style.playBtn, $style.toggle]" :aria-label="canPause ? $t('player__pause') : $t('player__play')" @click="togglePlay">
          <svg v-if="canPause" viewBox="0 0 1024 1024" aria-hidden="true"><use xlink:href="#icon-pause" /></svg>
          <svg v-else viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5.5 2v16l12-8Z" fill="currentColor" stroke="currentColor" stroke-width="4" stroke-linejoin="round" />
          </svg>
        </button>
        <button type="button" :class="$style.playBtn" :aria-label="$t('player__next')" @click="playNext()">
          <svg viewBox="0 0 1024 1024" aria-hidden="true"><use xlink:href="#icon-nextMusic" /></svg>
        </button>
        <common-play-queue-btn :class="$style.tool" @mouseenter="closeMini" @focusin="closeMini" />
      </div>
    </PlayProgress>
    <div :class="$style.tools">
      <span v-if="progressStyle === 'full'" :class="$style.time">
        {{ playProgress.nowPlayTimeStr }} / {{ playProgress.maxPlayTimeStr }}
      </span>
      <button
        type="button" :class="$style.tool" :aria-label="toggleDesktopLyricBtnTitle" :aria-pressed="appSetting['desktopLyric.enable']"
        @click="toggleDesktopLyric" @contextmenu="toggleLockDesktopLyric"
      >
        <svg viewBox="0 0 512 512" aria-hidden="true"><use :xlink:href="appSetting['desktopLyric.enable'] ? '#icon-desktop-lyric-on' : '#icon-desktop-lyric-off'" /></svg>
      </button>
      <common-volume-btn :class="$style.popupBtn" :detail="detail" />
      <slot name="tools" :tool-class="$style.tool" />
    </div>
    <common-list-add-modal v-model:show="isShowAddMusicTo" :music-info="playMusicInfo.musicInfo" />
  </div>
</template>

<script setup>
import { computed, ref } from '@common/utils/vueTools'
import { useRouter } from '@common/utils/vueRouter'
import { clipboardWriteText } from '@common/utils/electron'
import { LIST_IDS } from '@common/constants'
import { statusText, musicInfo, canPause, playInfo, playMusicInfo } from '@renderer/store/player/state'
import { RECENT_VIEW } from '@renderer/store/player/recentPlays'
import { tempListMeta } from '@renderer/store/list/state'
import { playProgress } from '@renderer/store/player/playProgress'
import { setMusicInfo, setShowPlayerDetail } from '@renderer/store/player/action'
import { appSetting } from '@renderer/store/setting'
import { togglePlay, playNext, playPrev } from '@renderer/core/player'
import { formatMusicName } from '@renderer/utils'
import useToggleDesktopLyric from '@renderer/utils/compositions/useToggleDesktopLyric'
import PlayProgress from './PlayProgress.vue'

const props = defineProps({ detail: Boolean })
const router = useRouter()
const isShowAddMusicTo = ref(false)
const { toggleDesktopLyricBtnTitle, toggleDesktopLyric, toggleLockDesktopLyric } = useToggleDesktopLyric()
const progressStyle = computed(() => props.detail ? 'full' : appSetting['common.playBarProgressStyle'])
const title = computed(() => musicInfo.name
  ? formatMusicName(appSetting['download.fileName'], musicInfo.name, musicInfo.singer)
  : '')

const showPlayerDetail = () => {
  if (playMusicInfo.musicInfo) setShowPlayerDetail(true)
}

const handleToMusicLocation = () => {
  const { listId, musicInfo } = playMusicInfo
  if (!listId || listId == LIST_IDS.DOWNLOAD || !musicInfo || playInfo.playIndex == -1) return
  if (listId === LIST_IDS.TEMP && tempListMeta.id === RECENT_VIEW) {
    void router.push({ path: '/list', query: { id: RECENT_VIEW, scrollIndex: 0 } })
    return
  }
  void router.push({ path: '/list', query: { id: listId, scrollIndex: playInfo.playIndex } })
}
</script>

<style lang="less" module>
@import './playBar.less';
</style>

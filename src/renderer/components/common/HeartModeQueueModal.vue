<template>
  <HeartDialog :show="queueOpen" :title="$t('heart_mode')" width="610px" @close="queueOpen = false">
    <template v-if="session">
      <div :class="$style.line">
        <h3>{{ $t('heart_mode') }}</h3>
        <base-btn min outline @click="queueOpen = false">{{ $t('btn_close') }}</base-btn>
      </div>
      <p :class="$style.seed">{{ $t('heart_seed', { name: seed.name }) }}</p>
      <div :class="$style.line">
        <span>{{ $t('heart_remaining', { count: session.queue.filter(allowed).length }) }}</span>
        <base-btn min :disabled="preparing || session.replacing || accountBusy" @click="replenish(true)">
          {{ $t(!account.ready ? account.nickname ? 'heart_refresh' : 'heart_scan' : 'heart_replace') }}
        </base-btn>
      </div>
      <p v-if="preparing || session.loading || session.error" role="status">
        {{ $t(preparing ? 'heart_preparing' : session.loading ? 'heart_loading' : 'heart_' + session.error) }}
      </p>
      <div :class="$style.now">
        <small>{{ $t('heart_now') }}</small>
        <span :title="musicInfo.name">{{ musicInfo.name }}</span>
        <span :title="musicInfo.singer">{{ musicInfo.singer }}</span>
        <small>{{ current?.interval }}</small>
      </div>
      <h4>{{ $t('heart_next') }}</h4>
      <div :class="$style.list">
        <base-virtualized-list :list="rows" key-name="key" :item-height="height">
          <template #default="{ item, index }">
            <div :class="[$style.row, { [$style.selected]: selected === item.song }]">
              <button
                :class="$style.song" :aria-label="item.song.name + ' · ' + item.song.singer"
                @dblclick="jump(item)" @keydown.enter.prevent="jump(item)" @click="selected = item.song"
              >
                <small>{{ index + 1 }}</small>
                <span>{{ item.song.name }}</span>
                <span>{{ item.song.singer }}</span>
                <small>{{ item.temp ? $t('heart_manual') : item.track.recommended ? $t('heart_recommended') : '' }}</small>
                <small>{{ item.song.interval }}</small>
              </button>
              <button :class="$style.more" :aria-label="$t('heart_more') + ' · ' + item.song.name" @click="select(item.song)">•••</button>
            </div>
          </template>
        </base-virtualized-list>
      </div>
      <div v-if="selected" ref="actions" :class="$style.actions">
        <span :title="selected.name">{{ selected.name }}</span>
        <base-btn min @click="add = true">{{ $t('list__add_to') }}</base-btn>
        <base-btn v-if="appSetting['download.enable']" min :disabled="!downloadable" @click="download = true">{{ $t('list__download') }}</base-btn>
        <base-btn min :disabled="!hasDetail" @click="handleOpenMusicDetail(0)">{{ $t('list__source_detail') }}</base-btn>
        <base-btn min :disabled="hasDislike(selected)" @click="dislike">{{ $t('list__dislike') }}</base-btn>
      </div>
      <div :class="$style.footer">
        <base-btn outline @click="exitHeart()">{{ $t('heart_exit') }}</base-btn>
      </div>
    </template>
  </HeartDialog>
  <common-list-add-modal v-model:show="add" :music-info="selected" />
  <common-download-modal v-model:show="download" :music-info="selected" />
</template>

<script setup>
import { computed, markRaw, nextTick, ref, shallowRef, watch } from '@common/utils/vueTools'
import HeartDialog from './HeartDialog.vue'
import { session, preparing, queueOpen } from '@renderer/store/heartMode/state'
import { account, accountBusy } from '@renderer/store/heartMode/account'
import { musicInfo, playMusicInfo, tempPlayList } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'
import { qualityList, isFullscreen } from '@renderer/store'
import { getFontSizeWithScreen } from '@renderer/utils'
import { unwrapMusicInfo } from '@renderer/utils/musicSdk/wy/heartMode'
import musicSdk from '@renderer/utils/musicSdk'
import { hasDislike } from '@renderer/core/dislikeList'
import { allowed, exitHeart, replenish } from '@renderer/core/player/heartMode'
import { upcoming } from '@renderer/core/player/heartQueue'
import { jumpHeart, playNext } from '@renderer/core/player'
import { removeTempPlayList } from '@renderer/store/player/action'
import useMusicActions from '@renderer/components/material/OnlineList/useMusicActions'

const height = computed(() => Math.ceil((isFullscreen.value ? getFontSizeWithScreen() : appSetting['common.fontSize']) * 2.6))
const current = computed(() => playMusicInfo.musicInfo && unwrapMusicInfo(playMusicInfo.musicInfo))
const seed = computed(() => unwrapMusicInfo(session.value.seed.musicInfo))
const rows = computed(() => !session.value ? [] : [
  ...tempPlayList.map((temp, i) => markRaw({ temp, song: unwrapMusicInfo(temp.musicInfo), key: 'temp' + i })),
  ...upcoming(session.value, allowed).map(track => markRaw({ track, song: unwrapMusicInfo(track.musicInfo), key: track.id })),
])
const selected = shallowRef(null)
watch(rows, list => {
  if (!add.value && !download.value && !list.some(item => item.song === selected.value)) selected.value = null
})
const actions = ref(null)
const add = ref(false)
const download = ref(false)
const downloadable = computed(() => selected.value?.meta.qualitys?.some(q => qualityList.value[selected.value.source]?.includes(q.type)))
const hasDetail = computed(() => !!musicSdk[selected.value?.source]?.getMusicDetailPageUrl)
const { handleOpenMusicDetail, handleDislikeMusic } = useMusicActions({ props: { get list() { return [selected.value] } } })
const dislike = async() => {
  await handleDislikeMusic(0)
  selected.value = null
}
const select = async song => {
  selected.value = song
  await nextTick()
  actions.value?.querySelector('button').focus()
}
watch([queueOpen, session, () => playMusicInfo.musicInfo], () => { if (!add.value && !download.value) selected.value = null })
const jump = item => {
  if (item.temp) {
    const index = tempPlayList.indexOf(item.temp)
    if (index < 0) return
    for (let i = 0; i < index; i++) removeTempPlayList(0)
    void playNext()
  } else jumpHeart(item.track)
}
</script>

<style lang="less" module>
.line, .actions, .row, .footer {
  display: flex;
  align-items: center;
  gap: 8px;
  button { min-height: 26px; }
}
.line { justify-content: space-between; }
.seed { margin-top: -8px; max-height: 3em; overflow-y: auto; }
.now, .song {
  display: grid;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.now {
  grid-template-columns: auto 2fr 1fr auto;
  padding: 10px;
  border-radius: 4px;
  background-color: var(--color-primary-alpha-900);
}
.list { height: 35vh; min-height: 80px; }
.row {
  height: 100%;
  border-radius: 4px;
  &:hover, &.selected { background: var(--color-primary-alpha-900); }
  button {
    background: transparent;
    color: inherit;
    border: none;
    cursor: pointer;
    height: 100%;
    &:focus-visible { outline-offset: -2px; }
  }
}
.song {
  flex: auto;
  grid-template-columns: 2.4em minmax(0, 2fr) minmax(0, 1fr) 5.2em 3em;
  text-align: left;
  small { font-size: 12px; text-align: center; }
}
.more { min-width: 30px; }
.song span, .now span, .actions span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.actions {
  flex-wrap: wrap;
  span { flex: 1; }
}
.footer { justify-content: flex-end; }
</style>

<template>
  <section :class="$style.recent" :aria-label="$t('recent_title')" :aria-busy="loading">
    <header :class="$style.header" @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop>
      <h2 ref="title" tabindex="-1">{{ $t('recent_title') }}<span v-if="entries.length && !failed"> · {{ songs.length }}</span></h2>
      <template v-if="entries.length && !failed">
        <base-input
          ref="search" v-model="query" type="search" :trim="false" :class="$style.search"
          :placeholder="$t('recent_search')" :aria-label="$t('recent_search')" @keydown.esc.stop="query = ''"
        />
        <div :class="$style.buttons">
          <ListActions :disabled="!songs.length || starting" @play="play(songs, 0)" />
          <base-btn :disabled="removing" @click="remove(entries, true)">{{ $t('recent_clear') }}</base-btn>
        </div>
      </template>
    </header>
    <p v-if="recentWriteFailed" role="alert" :class="$style.warning">{{ $t('recent_save_failed') }}</p>
    <div v-if="failed" role="alert" :class="$style.status">
      {{ $t('recent_load_failed') }}
      <base-btn :disabled="loading" @click="load">{{ $t('retry') }}</base-btn>
    </div>
    <p v-else-if="!songs.length" role="status" :class="$style.status">
      {{ $t(entries.length ? 'recent_no_match' : loading ? 'loading' : 'recent_empty') }}
    </p>
    <SongTable
      v-else ref="table" :class="$style.songs" :list="songs" :row-key="rowKey" :row-state="rowState"
      :actions="actions" :played-at="playedAt" @show-menu="$emit('show-menu')"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from '@common/utils/vueTools'
import { dateFormat } from '@common/utils/common'
import { LIST_IDS } from '@common/constants'
import { useI18n } from '@renderer/plugins/i18n'
import { dialog } from '@renderer/plugins/Dialog'
import { getRecentPlays, removeRecentPlays } from '@renderer/utils/ipc'
import { useRefreshHandler } from '@renderer/utils/refreshView'
import { matchRecentDownloads, RECENT_VIEW, recentRevision, recentWriteFailed } from '@renderer/store/player/recentPlays'
import { getDownloadList } from '@renderer/store/download/action'
import { downloadList } from '@renderer/store/download/state'
import { setTempList } from '@renderer/store/list/action'
import { playMusicInfo } from '@renderer/store/player/state'
import { addTempPlayList } from '@renderer/store/player/action'
import { playList } from '@renderer/core/player'
import { appSetting } from '@renderer/store/setting'
import { assertApiSupport } from '@renderer/store/utils'
import ListActions from '@renderer/components/common/ListActions.vue'
import SongTable from '@renderer/components/material/SongTable/index.vue'
import type { Song, SongActions, SongRowState } from '@renderer/components/material/SongTable/types'

defineEmits<{ 'show-menu': [] }>()
const t = useI18n()
const table = ref()
const title = ref<HTMLElement>()
const search = ref()

const entries = shallowRef<LX.Player.RecentPlay[]>([])
const loading = ref(false)
const failed = ref(false)
const removing = ref(false)
const starting = ref(false)
const query = ref('')
defineExpose({
  hideMenu: () => table.value?.close(),
  locate: () => {
    query.value = ''
    table.value?.scrollToTop()
  },
})
let request = 0
const load = async() => {
  const current = ++request
  loading.value = true
  try {
    const result = await getRecentPlays()
    if (result.some(row => row.downloadId)) await getDownloadList()
    if (current !== request) return
    failed.value = false
    entries.value = result
    if (!result.length) query.value = ''
  } catch (error) {
    if (current !== request) return
    console.error('Failed to load recent plays', error)
    failed.value = true
  } finally {
    if (current === request) loading.value = false
  }
}
watch(recentRevision, () => { void load() }, { immediate: true })
useRefreshHandler({ can: true, busy: () => loading.value, run: load })
const focusSearch = () => search.value?.focus()
window.key_event.on('key_mod+f_down', focusSearch)
onBeforeUnmount(() => {
  request++
  window.key_event.off('key_mod+f_down', focusSearch)
})

const filtered = computed(() => {
  const term = query.value.trim().toLowerCase()
  if (!term) return entries.value
  return entries.value.filter(({ musicInfo }) =>
    [musicInfo.name, musicInfo.singer, musicInfo.meta.albumName].some(field => field?.toLowerCase().includes(term)))
})
const songs = computed(() => filtered.value.map(row => row.musicInfo))
watch(query, () => { table.value?.scrollToTop() })
const downloads = computed(() => {
  const pairs: Array<[string, string]> = []
  for (const { downloadId, musicInfo } of entries.value) {
    if (downloadId) pairs.push([musicInfo.id, downloadId])
  }
  return matchRecentDownloads(pairs, downloadList)
})
const rowKey = (song: Song) => song.id
const rowState = (song: Song): SongRowState => {
  const current = playMusicInfo.musicInfo
  const supported = assertApiSupport(song.source)
  return {
    current: (current && 'progress' in current ? current.metadata.musicInfo.id : current?.id) === song.id,
    playable: true,
    muted: !supported && !downloads.value.has(song.id),
    downloadable: song.source !== 'local' && supported,
    sourceLabel: appSetting['list.isShowSource'] ? song.source : undefined,
  }
}
const playedAt = (index: number) => {
  const date = new Date(filtered.value[index].playedAt)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) return dateFormat(date, 'h:m')
  return dateFormat(date, date.getFullYear() === now.getFullYear() ? 'M-D h:m' : 'Y-M-D')
}

const play = async(list: Song[], index: number) => {
  if (starting.value || !list[index]) return
  starting.value = true
  try {
    // 固定点播时的顺序，历史置顶、搜索和移除都不能重排正在播放的队列。
    const tasks = new Map<string, LX.Download.ListItem>()
    for (const song of list) {
      const task = downloads.value.get(song.id)
      if (task) tasks.set(song.id, task)
    }
    await setTempList(RECENT_VIEW, [...list], tasks)
    playList(LIST_IDS.TEMP, index)
  } catch (error) {
    console.error('Failed to start recent plays', error)
    void dialog(t('recent_play_failed'))
  } finally {
    starting.value = false
  }
}
const remove = async(rows: LX.Player.RecentPlay[], all: boolean) => {
  if (removing.value || !rows.length) return
  removing.value = true
  try {
    if ((all || rows.length > 1) && !await dialog.confirm({
      message: t(all ? 'recent_clear_prompt' : 'recent_remove_prompt', { count: rows.length }),
      confirmButtonText: t(all ? 'recent_clear' : 'list__remove'),
    })) return
    await removeRecentPlays(rows.map(row => row.sequence))
    await load()
    await nextTick()
    if (!entries.value.length) title.value?.focus()
    else if (!songs.value.length) focusSearch()
  } catch (error) {
    console.error('Failed to remove recent plays', error)
    void dialog(t('recent_remove_failed'))
  } finally {
    removing.value = false
  }
}
const actions: SongActions = {
  play: index => { void play(songs.value, index) },
  playMany: (selected, start) => { void play(selected, selected.indexOf(start)) },
  playLater: selected => { addTempPlayList(selected.map(song => ({ listId: null, musicInfo: downloads.value.get(song.id) ?? song }))) },
  removeRecent: selected => {
    const targets = new Set(selected)
    void remove(entries.value.filter(row => targets.has(row.musicInfo)), false)
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.recent {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  color: var(--color-font);
}
.header {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px var(--page-inset);
  .buttons {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2 {
    margin-right: auto;
    font-size: 20px;
    font-weight: 600;
    color: var(--color-song-title);
    span { font-size: @font-secondary; font-weight: 400; color: var(--color-caption); }
  }
  .search {
    width: clamp(128px, 16vw, 216px);
    box-sizing: border-box;
    height: 32px;
    &:focus-visible { outline: 2px solid var(--color-accent-text); }
  }
}
.status {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: auto;
  padding: 12px;
  font-size: @font-body;
  color: var(--color-caption);
}
.warning { padding: 4px var(--page-inset); font-size: @font-secondary; }
.songs { flex: 1; min-height: 0; }
</style>

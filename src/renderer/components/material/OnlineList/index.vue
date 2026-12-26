<template>
  <SongTable
    ref="table" :list="list" :row-key="rowKey" :row-state="rowState" :actions="actions" :query-token="queryToken"
    :no-item="noItem" :search-result="!!sourceGroups" :expanded-index="expandedIndex" :expanded-lines="expandedLines"
    @collapse="$emit('update:expandedIndex', -1)" @show-menu="$emit('show-menu')"
  >
    <template #source="{ item, index }: RowSlot">
      <SourceSelector
        v-if="sourceGroups?.has(item.id)" :group="sourceGroups.get(item.id)!" :index="index" :expanded="index === expandedIndex"
        @toggle="$emit('update:expandedIndex', expandedIndex === index ? -1 : index)"
      />
    </template>
    <template #expanded="{ item, index, height, download }: ExpandedSlot">
      <SourcePanel
        v-if="sourceGroups?.has(item.id)"
        :group="sourceGroups.get(item.id)!" :index="index" :height="height"
        @choose="$emit('select-source', rowKey(item), $event)" @play="playRelease" @download="download([$event])"
      />
    </template>
    <template #footer>
      <div :class="$style.pagination">
        <material-pagination :count="total" :limit="limit" :page="page" @btn-click="$emit('togglePage', $event)" />
      </div>
    </template>
  </SongTable>
</template>

<script setup lang="ts">
import { computed, ref } from '@common/utils/vueTools'
import { assertApiSupport } from '@renderer/store/utils'
import { playMusicInfo } from '@renderer/store/player/state'
import { qualityTier, type SourceGroup } from '@renderer/store/search/music/groups'
import { useI18n } from '@renderer/plugins/i18n'
import SongTable from '../SongTable/index.vue'
import type { Song, SongRowState, RowSlot, ExpandedSlot } from '../SongTable/types'
import SourceSelector from './SourceSelector.vue'
import SourcePanel from './SourcePanel.vue'
import usePlay from './usePlay'
import useSourceLabels from './useSourceLabels'

const props = defineProps<{
  list: Song[]
  page: number
  limit: number
  total: number
  sourceGroups?: Map<string, SourceGroup>
  expandedIndex?: number
  queryToken?: number
  noItem?: string
}>()
const emit = defineEmits<{
  'update:expandedIndex': [index: number]
  'select-source': [id: string, choice: string]
  'show-menu': []
  'play-list': [index: number]
  togglePage: [page: number]
}>()
const t = useI18n()
const { tierName } = useSourceLabels()
const table = ref()
const rowKey = (song: Song) => props.sourceGroups?.get(song.id)?.id ?? song.id
const currentSongId = computed(() => {
  const song = playMusicInfo.musicInfo
  return song && 'progress' in song ? song.metadata.musicInfo.id : song?.id
})
const badge = (song: Song, group?: SourceGroup) => {
  if (group) {
    if (!group.highest) return
    const tier = qualityTier(group.highest)
    if (tier === 'standard') return
    const quality = tierName(tier)
    return group.choice ? t('search__highest', { quality }) : quality
  }
  if (song.source === 'local') return
  const qualities = song.meta._qualitys
  if (qualities.flac24bit) return t('tag__lossless_24bit')
  if (qualities.ape ?? qualities.flac ?? qualities.wav) return t('tag__lossless')
  if (qualities['320k']) return t('tag__high_quality')
}
const rowState = (song: Song): SongRowState => {
  const group: SourceGroup | undefined = props.sourceGroups?.get(song.id)
  return {
    current: group ? group.releases.some(release => release.song.id === currentSongId.value) : song.id === currentSongId.value,
    playable: !group || !!group.selected.quality,
    downloadable: group ? !!group.selected.quality : song.source !== 'local' && assertApiSupport(song.source),
    likeTarget: group?.netease,
    badge: badge(song, group),
  }
}
const expandedLines = computed(() => {
  const song = props.list[props.expandedIndex ?? -1]
  const group: SourceGroup | undefined = song && props.sourceGroups?.get(song.id)
  if (!group || group.choices.length < 2) return 0
  return group.releases.reduce((sum, release) => sum + release.lines, 1)
})
const { actions, playRelease } = usePlay(props, index => { emit('play-list', index) })

defineExpose({
  handleMenuClick: () => table.value?.close(),
  removeAllSelect: () => table.value?.clear(),
  scrollToTop: () => table.value.scrollToTop(),
  getRowPosition: () => table.value.getRowPosition(),
  scrollToRowPosition: (position: number) => table.value.scrollToRowPosition(position),
})
</script>

<style lang="less" module>
.pagination { text-align: center; padding: 15px 0; }
</style>

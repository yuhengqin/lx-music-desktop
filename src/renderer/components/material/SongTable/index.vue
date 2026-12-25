<template>
  <div
    ref="table" :class="[$style.table, { [$style.withSource]: searchResult, [$style.withTime]: playedAt }]"
    :style="{ '--line': height + 'px', '--actions': (2 + Number(likes) + Number(inlineDownload)) }"
  >
    <div class="thead" :class="$style.header">
      <span>#</span><span>{{ $t('music_name') }}</span><span>{{ $t('music_singer') }}</span>
      <span>{{ $t('music_album') }}</span><span>{{ $t('music_time') }}</span>
      <span v-if="searchResult">{{ $t('search__sources') }}</span>
      <span v-if="playedAt">{{ $t('recent_time') }}</span><span>{{ likes ? $t('list__like') : '' }}</span>
    </div>
    <div v-show="!noItem" :class="$style.content">
      <base-virtualized-list
        ref="listRef" :list="list" :key-name="rowKey" :item-height="height" :expansion="expansion"
        container-class="scroll" content-class="list" @scroll="onScroll"
        @click.capture="dismissMenu" @contextmenu.capture="copySelection" @keydown.a="selectAll" @keydown.esc="collapse"
      >
        <template #default="{ item, index }: RowSlot">
          <div :class="$style.result" @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop>
            <SongRow
              :song="item" :state="rowState(item, index)" :index="index" :active="selected.has(index)"
              :played-at="playedAt?.(index)"
              :highlighted="highlighted === index" :menu-index="target?.index" :bind-like="bindLike"
              :more-open="target?.index === index && target?.origin === 'more'" :likes="likes" :search-result="searchResult" :inline-download="inlineDownload"
              @row-click="rowClick($event, index)" @menu="showMenu(index, $event)" @close="close"
              @play="actions.play(index)" @add="add([item])" @download="download([item])"
            >
              <template #source><slot name="source" :item="item" :index="index" /></template>
            </SongRow>
            <slot v-if="index === expansion.index" name="expanded" :item="item" :index="index" :height="height" :download="download" />
          </div>
        </template>
        <template #footer><slot name="footer" /></template>
      </base-virtualized-list>
    </div>
    <div v-if="noItem" :class="$style.noItem">{{ noItem }}</div>
    <common-list-add-modal
      v-model:show="adding" :is-move="moving" :from-list-id="management?.listId" :exclude-list-id="excludeListIds"
      :music-info="addSongs[0] ?? null" teleport="#view"
    />
    <common-list-add-modal
      v-model:show="addingMany" :is-move="moving" :from-list-id="management?.listId" :exclude-list-id="excludeListIds"
      :music-list="addSongs" teleport="#view" @confirm="clear"
    />
    <common-download-modal v-model:show="downloading" :music-info="downloadSongs[0] ?? null" :list-id="management?.listId" teleport="#view" />
    <common-download-multiple-modal v-model:show="downloadingMany" :list="downloadSongs" :list-id="management?.listId" teleport="#view" @confirm="clear" />
    <base-menu :model-value="visible" keyboard :menus="menus" :xy="location" @menu-click="execute" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from '@common/utils/vueTools'
import { clipboardWriteText } from '@common/utils/electron'
import { appSetting } from '@renderer/store/setting'
import { canShowLikes as likes } from '@renderer/store/heartMode/likes'
import { useSongRowHeight } from '@renderer/utils/compositions/useSongRowHeight'
import useSelection from './useSelection'
import useSongMenu from './useSongMenu'
import SongRow from './SongRow.vue'
import type { Song, SongRowState, SongActions, ListManagement, MenuRequest, RowSlot } from './types'

const props = defineProps<{
  list: Song[]
  rowKey: (song: Song) => string
  rowState: (song: Song, index: number) => SongRowState
  actions: SongActions
  management?: ListManagement
  noItem?: string
  highlighted?: number
  expandedIndex?: number
  expandedLines?: number
  queryToken?: number
  searchResult?: boolean
  playedAt?: (index: number) => string
}>()
const emit = defineEmits<{ 'show-menu': [], scroll: [], collapse: [] }>()
const table = ref<HTMLElement>()
const listRef = ref()
const height = useSongRowHeight()
const expansion = computed(() => ({
  index: props.expandedLines ? props.expandedIndex ?? -1 : -1,
  height: (props.expandedLines ?? 0) * height.value,
}))
const excludeListIds = computed(() => props.management ? [props.management.listId] : [])
const narrow = ref(false)
const inlineDownload = computed(() => appSetting['download.enable'] && !narrow.value)
const observer = new ResizeObserver(([entry]) => {
  narrow.value = entry.contentRect.width < 800
})
onMounted(() => { observer.observe(table.value!) })
onBeforeUnmount(() => { observer.disconnect() })

const { selected, clear, select, selectAll } = useSelection(props)
const {
  menus, location, target, visible, open, close, execute, bindLike,
  adding, addingMany, moving, addSongs, add,
  downloading, downloadingMany, downloadSongs, download,
} = useSongMenu(props, selected, clear, inlineDownload)

const onScroll = () => {
  if (target.value) close()
  emit('scroll')
}
const showMenu = (index: number, request: MenuRequest) => {
  lastClick = undefined
  emit('show-menu')
  void open(index, request)
}
let lastClick: { key: string, time: number } | undefined
watch(() => props.list, () => { lastClick = undefined })
const dismissMenu = (event: MouseEvent) => {
  const button = (event.target as Element).closest('button')
  if (!button) return
  lastClick = undefined
  if (target.value && !button.hasAttribute('data-song-more')) close()
}
const rowClick = (event: MouseEvent, index: number) => {
  if (target.value) return
  select(event, index)
  const song = props.list[index]
  if (event.shiftKey || event.ctrlKey || event.metaKey || !props.rowState(song, index).playable) {
    lastClick = undefined
    return
  }
  const key = props.rowKey(song)
  const time = performance.now()
  if (lastClick && lastClick.key === key && time - lastClick.time <= 400) {
    lastClick = undefined
    props.actions.play(index)
  } else lastClick = { key, time }
}
const copySelection = (event: MouseEvent) => {
  const selection = window.getSelection()
  const element = event.target as HTMLElement
  if (!element.classList.contains('select') || !selection || selection.isCollapsed || !selection.containsNode(element, true)) return
  event.preventDefault()
  event.stopPropagation()
  const container = table.value!
  container.classList.add('copying')
  requestAnimationFrame(() => {
    const text = selection.toString().split(/\n\n/).map(s => s.replace(/\n/g, '  ')).join('\n').trim()
    container.classList.remove('copying')
    if (text) clipboardWriteText(text)
  })
}
const collapse = async(event: KeyboardEvent) => {
  if (!expansion.value.height || visible.value) return
  event.stopPropagation()
  event.preventDefault()
  const index = expansion.value.index
  emit('collapse')
  await new Promise(resolve => requestAnimationFrame(resolve))
  const trigger = () => table.value?.querySelector<HTMLElement>('[data-source-index="' + index + '"]')
  if (!trigger()) {
    listRef.value?.scrollToIndex(index)
    await new Promise(resolve => requestAnimationFrame(resolve))
  }
  trigger()?.focus()
}
defineExpose({
  clear,
  close,
  scrollToIndex: (index: number, offset?: number, animate?: boolean, done?: () => void) => listRef.value.scrollToIndex(index, offset, animate, done),
  scrollToTop: () => listRef.value.scrollTo(0, true),
  getRowPosition: () => listRef.value.getRowPosition(),
  scrollToRowPosition: (position: number) => listRef.value.scrollToRowPosition(position),
})
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.table {
  --accent: var(--color-accent-text);
  --secondary: var(--color-caption);
  --song-number: 40px;
  --song-source-width: 7rem;
  --action-width: calc(var(--actions) * var(--song-action-size));
  --song-columns: var(--song-number) minmax(0, 1fr) repeat(2, var(--song-meta-column)) var(--song-duration) var(--action-width);
  &.withSource {
    --song-columns: var(--song-number) minmax(0, 1fr) clamp(88px, calc(20% - 2.625rem), 20%)
      clamp(4rem, calc(35% - 11rem), 22%) var(--song-duration) var(--song-source-width) var(--action-width);
  }
  &.withTime {
    --song-columns: var(--song-number) minmax(0, 1fr) 18% 17% var(--song-duration) 8rem var(--action-width);
    container-type: inline-size;
    @container (width < 650px) {
      .header, :global(.list-item) {
        --song-columns: var(--song-number) minmax(0, 1fr) 22% var(--song-duration) 8rem var(--action-width);
        > :nth-child(4) { display: none; }
      }
    }
    @container (width < 565px) {
      .header, :global(.list-item) {
        --song-columns: var(--song-number) minmax(0, 1fr) 22% 8rem var(--action-width);
        > :nth-child(5) { display: none; }
      }
    }
  }
  overflow: hidden;
  height: 100%;
  min-width: 0;
  flex: auto;
  display: flex;
  flex-direction: column;
}
.header {
  display: grid;
  grid-template-columns: var(--song-columns);
  align-items: center;
  font-size: @font-secondary;
  color: var(--color-caption);
  font-weight: 400;
  line-height: 18px;
  span { padding: 0 6px; .mixin-ellipsis-1(); }
  span:first-child { text-align: center; }
  span:last-child { padding: 0; }
}
.content { flex: auto; min-height: 0; }
.noItem {
  flex: auto;
  display: grid;
  place-items: center;
  font-size: 24px;
  color: var(--color-font-label);
}
.result {
  font-size: @font-secondary;
  button {
    background: transparent;
    color: inherit;
    border: 0;
    border-radius: @form-radius;
    font: inherit;
    height: 28px;
    min-width: 24px;
    white-space: nowrap;
    cursor: pointer;
    &:hover { color: var(--accent); background: var(--color-button-background-hover); }
    &:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  }
}
</style>

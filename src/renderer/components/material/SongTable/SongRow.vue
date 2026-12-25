<template>
  <div
    class="list-item" :class="[$style.row, { selected: highlighted || menuIndex === index, active, [$style.muted]: state.muted }]"
    :aria-current="state.current || undefined" @click="$emit('row-click', $event)" @contextmenu="context"
  >
    <SongNumber :index="index" :name="song.name" :playable="state.playable" @play="$emit('play')" />
    <div class="name" :class="$style.title">
      <span class="select name" :aria-label="song.name">{{ song.name }}</span>
      <span v-if="state.badge" class="no-select" :class="$style.badge">{{ state.badge }}</span>
      <span v-if="state.sourceLabel" class="no-select" :class="$style.label">{{ state.sourceLabel }}</span>
    </div>
    <span class="select" :aria-label="song.singer">{{ song.singer }}</span>
    <span class="select" :aria-label="song.meta.albumName">{{ song.meta.albumName }}</span>
    <span class="no-select" :class="$style.time">{{ song.interval || '--/--' }}</span>
    <div v-if="searchResult" :class="$style.source" @click.stop><slot name="source" /></div>
    <span v-if="playedAt != null" :class="[$style.time, $style.playedAt]">{{ playedAt }}</span>
    <div :class="$style.actions" @click.stop>
      <div v-if="likes" :class="$style.heart">
        <common-netease-like-btn ref="like" :music="state.likeTarget ?? song" compact song-row :menu-open="menuIndex != null" />
      </div>
      <div :class="[$style.shortcuts, { [$style.always]: menuIndex === index || appSetting['list.actionButtonsVisible'] }]">
        <button type="button" :aria-label="$t('search__add_to_list')" @click="$emit('add')">
          <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-collect" /></svg>
        </button>
        <button v-if="inlineDownload && state.downloadable" type="button" :aria-label="$t('list__download')" @click="$emit('download')">
          <svg aria-hidden="true" viewBox="0 0 475.078 475.077"><use xlink:href="#icon-download" /></svg>
        </button>
        <button type="button" data-song-more :aria-label="$t('heart_more')" :aria-expanded="moreOpen" @click="more">•••</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import SongNumber from './SongNumber.vue'
import type { LikeControl, MenuRequest, Song, SongRowState } from './types'

const props = defineProps<{
  song: Song
  state: SongRowState
  index: number
  active: boolean
  highlighted: boolean
  menuIndex?: number
  moreOpen: boolean
  searchResult?: boolean
  playedAt?: string
  likes: boolean
  bindLike: (song: Song, control: LikeControl) => () => void
  inlineDownload: boolean
}>()
const emit = defineEmits<{
  'row-click': [event: MouseEvent]
  menu: [request: MenuRequest]
  play: []
  add: []
  download: []
  close: []
}>()
const like = ref<LikeControl | null>(null)
// 合组可能重建虚拟行。由当前菜单所在行绑定红心，换行或卸载时撤销旧绑定。
watch([() => props.menuIndex === props.index, () => props.state.likeTarget ?? props.song, like], ([active, song, control], _, cleanup) => {
  if (active && control) cleanup(props.bindLike(song, control))
}, { flush: 'post' })
const context = (event: MouseEvent) => {
  event.preventDefault()
  emit('menu', { origin: 'context', x: event.pageX, y: event.pageY })
}
const more = (event: MouseEvent) => {
  if (props.moreOpen) {
    emit('close')
    return
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  emit('menu', { origin: 'more', x: rect.left, y: rect.bottom })
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
:global(.list) .row:global(.list-item) {
  display: grid;
  grid-template-columns: var(--song-columns);
  height: var(--line);
  > span, .title { padding: 0 6px; min-width: 0; }
  > span, .title > span:first-child { .mixin-ellipsis-1(); }
  // 音源不可用不影响查看播放时间和红心。
  &.muted > :not(.actions, .playedAt), &.muted .shortcuts > button { opacity: .5; }
  &:focus-within:not(:global(.active)) { background: var(--color-primary-background-hover); }
  &:hover, &:focus-within {
    .shortcuts { opacity: 1; pointer-events: auto; }
  }
  &[aria-current=true] .title > span:first-child { color: var(--accent); }
}
.actions, .shortcuts, .heart, .title {
  display: flex;
  align-items: center;
}
.title > span:first-child {
  color: var(--color-song-title);
  font-size: @font-body;
  font-weight: 500;
}
.time { color: var(--color-caption); font-variant-numeric: tabular-nums; }
.badge, .label {
  flex: none;
  margin-left: 6px;
  padding: 0 4px;
  font-size: @font-tag;
  font-weight: 500;
  line-height: 16px;
  color: var(--accent);
}
.badge {
  border: 1px solid color-mix(in srgb, currentColor 46%, transparent);
  border-radius: 3px;
}
.source {
  min-width: 0;
  &:has(button) + .actions { --heart-hint-gap: calc(var(--song-source-width) + 6px); }
}
.heart { width: var(--song-action-size); justify-content: center; }
.shortcuts {
  flex: auto;
  opacity: 0;
  pointer-events: none;
  button {
    padding: 0;
    width: var(--song-action-size);
    display: grid;
    place-items: center;
    &:last-child { margin-left: auto; }
  }
  svg { height: 16px; width: 16px; }
  &.always { opacity: 1; pointer-events: auto; }
  @media (hover: none) { opacity: 1; pointer-events: auto; }
}
</style>

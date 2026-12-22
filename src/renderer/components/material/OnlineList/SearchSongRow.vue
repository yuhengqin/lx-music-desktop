<template>
  <div :class="$style.result" :style="{ '--line': height + 'px' }" @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop>
    <div
      class="list-item" :class="[$style.row, { selected, active }]"
      @click="$emit('row-click', $event)" @contextmenu="$emit('menu', $event)"
    >
      <div class="num no-select" :class="$style.number" @click.stop>
        <button v-if="group.selected.quality" type="button" :aria-label="$t('list__play')" :aria-description="song.name" @click="$emit('play')">
          <span>{{ index + 1 }}</span>
          <svg aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
        </button>
        <span v-else>{{ index + 1 }}</span>
      </div>
      <div class="name" :class="$style.title">
        <span class="select name" :aria-label="song.name">{{ song.name }}</span>
        <span v-if="badge" class="no-select" :class="$style.badge">{{ badge }}</span>
      </div>
      <span class="select" :aria-label="song.singer">{{ song.singer }}</span>
      <span class="select" :aria-label="song.meta.albumName">{{ song.meta.albumName }}</span>
      <span class="no-select" :class="$style.time">{{ song.interval || '--/--' }}</span>
      <div :class="$style.source">
        <button
          v-if="group.choices.length > 1" type="button" :data-source-index="index" :aria-expanded="expanded"
          :aria-label="$t('search__song_source', { name: song.name + ' · ' + song.singer }) + ' · ' + entry"
          :aria-controls="expanded ? panelId : undefined" @click.stop="$emit('toggle')"
        >
          <span>{{ entry }}</span>
        </button>
        <span v-else-if="!group.selected.quality">{{ $t('search__browse_only') }}</span>
      </div>
      <div :class="$style.actions" @click.stop>
        <div :class="$style.heart"><common-netease-like-btn :music="group.netease ?? song" compact search-result /></div>
        <div :class="[$style.shortcuts, { [$style.always]: appSetting['list.actionButtonsVisible'] }]">
          <button type="button" :aria-label="$t('search__add_to_list')" @click="$emit('add')">
            <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-collect" /></svg>
          </button>
          <button v-if="group.selected.quality && appSetting['download.enable']" type="button" :aria-label="$t('list__download')" @click="$emit('download')">
            <svg aria-hidden="true" viewBox="0 0 475.078 475.077"><use xlink:href="#icon-download" /></svg>
          </button>
          <button type="button" :aria-label="$t('heart_more')" :aria-expanded="selected" @click="more">•••</button>
        </div>
      </div>
    </div>
    <section v-if="expanded" :id="panelId" :class="$style.panel" :aria-label="$t('search__song_source', { name: song.name })">
      <div :class="$style.summary">
        <button type="button" :aria-pressed="!group.choice" @click="$emit('choose', '')">{{ $t('search__auto_source') }}</button>
        <span role="status">{{ status }}</span>
      </div>
      <table :aria-label="$t('search__sources')">
        <colgroup>
          <col style="width: 30%;">
          <col span="4">
          <col style="width: 9rem;">
        </colgroup>
        <tbody>
          <tr v-for="release in group.releases" :key="release.song.id" :style="{ height: release.lines * height + 'px' }">
            <th scope="row">
              <div>
                <span>{{ sourceName(release.song.source) }}</span>
                <span v-if="release.album" :class="$style.album">{{ release.album }}</span>
              </div>
            </th>
            <template v-if="release.quality">
              <td v-for="tier in tiers" :key="tier">
                <button
                  v-for="option in release.cells.get(tier)" :key="option.key" type="button" :class="$style.quality" ignore-tip
                  :aria-pressed="song.id === release.song.id && group.selected.quality === option.quality"
                  :aria-label="sourceName(release.song.source) + ' · ' + tierName(tier) + ' · ' + format(option.quality)"
                  :aria-description="release.album"
                  @click="$emit('choose', option.key)"
                >
                  {{ release.cells.get(tier).length > 1 ? option.quality.toUpperCase() : tierName(tier) }}
                  <span role="tooltip" :class="$style.hint">{{ format(option.quality) }}</span>
                </button>
              </td>
              <td :class="$style.commands">
                <button type="button" @click="$emit('play', release.song)">{{ $t('list__play') }}</button>
                <button v-if="appSetting['download.enable']" type="button" @click="$emit('download', release.song)">{{ $t('list__download') }}</button>
              </td>
            </template>
            <td v-else colspan="5" :class="$style.browse">
              <button
                type="button" :aria-pressed="song.id === release.song.id"
                :aria-description="[sourceName(release.song.source), release.album].filter(Boolean).join(' · ')"
                @click="$emit('choose', release.choices[0].key)"
              >{{ $t('search__browse_only') }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { sourceNames } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import { useI18n } from '@renderer/plugins/i18n'
import { qualityTier, type SourceGroup } from '@renderer/store/search/music/groups'

const props = defineProps<{
  group: SourceGroup
  index: number
  height: number
  expanded: boolean
  selected: boolean
  active: boolean
}>()
const emit = defineEmits<{
  'row-click': [event: MouseEvent]
  menu: [point: { pageX: number, pageY: number }]
  toggle: []
  choose: [key: string]
  play: [song?: LX.Music.MusicInfoOnline]
  download: [song?: LX.Music.MusicInfoOnline]
  add: []
}>()
const t = useI18n()
const sourceName = (source: LX.OnlineSource) => sourceNames.value[source]
const tiers = ['standard', 'high', 'lossless', 'hires'] as const
const tierName = (tier: typeof tiers[number]) => tier === 'hires' ? 'Hi-Res' : t(`search__${tier}` as const)
const format = (quality: LX.Quality) => {
  if (quality === 'flac24bit') return 'FLAC · 24 bit'
  return quality.endsWith('k') ? 'MP3 · ' + quality.slice(0, -1) + ' kbps' : quality.toUpperCase()
}
const song = computed(() => props.group.selected.song)
const panelId = computed(() => 'search-releases-' + props.index)
const badge = computed(() => {
  const { highest, choice } = props.group
  if (!highest || qualityTier(highest) === 'standard') return ''
  const quality = tierName(qualityTier(highest))
  return choice ? t('search__highest', { quality }) : quality
})
const entry = computed(() => {
  const { count, selected, choice, releases } = props.group
  if (props.expanded) return t('history_collapse')
  if (choice) {
    const name = sourceName(selected.song.source).replace(/音[乐樂]$/, '')
    return name + ' · ' + (selected.quality ? tierName(qualityTier(selected.quality)) : t('search__browse_only'))
  }
  if (count > 1) return t('search__source_count', { count })
  return t(releases.length > 1 ? 'search__releases' : 'search__quality')
})
const status = computed(() => {
  const { choice, selected: { song, quality, album } } = props.group
  const selection = [sourceName(song.source), quality ? tierName(qualityTier(quality)) : t('search__browse_only'), album].filter(Boolean).join(' · ')
  return t(choice ? 'search__chosen' : 'search__preferred', { selection })
})
const more = (event: MouseEvent) => {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  emit('menu', { pageX: rect.left, pageY: rect.bottom })
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.result {
  --accent: color-mix(in srgb, var(--color-primary-dark-400) 65%, var(--color-font));
  --secondary: color-mix(in srgb, var(--color-font) 76%, transparent);
  font-size: @font-secondary;
  button {
    background: transparent;
    color: inherit;
    border: 0;
    padding: 0 6px;
    border-radius: @form-radius;
    font: inherit;
    height: 28px;
    min-width: 24px;
    white-space: nowrap;
    cursor: pointer;
    &:hover { color: var(--accent); background: var(--color-button-background-hover); }
    &:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  }
  svg { height: 16px; width: 16px; }
}
.result .row:global(.list-item) {
  display: grid;
  grid-template-columns: var(--song-columns);
  height: var(--line);
  > span, .title { padding: 0 6px; min-width: 0; }
  > span, .title > span:first-child { .mixin-ellipsis-1(); }
  &:focus-within:not(:global(.active)) { background: var(--color-primary-background-hover); }
  &:hover, &:focus-within {
    .shortcuts { opacity: 1; pointer-events: auto; }
    .number button {
      span { display: none; }
      svg { display: block; }
    }
  }
}
.number, .actions, .shortcuts, .heart, .title, .summary {
  display: flex;
  align-items: center;
}
.number {
  color: var(--secondary);
  justify-content: center;
  font-size: @font-caption;
  font-variant-numeric: tabular-nums;
  svg { display: none; color: var(--accent); width: 13px; height: 13px; }
}
.title > span:first-child {
  font-size: @font-body;
  font-weight: 500;
}
.time { font-variant-numeric: tabular-nums; }
.badge {
  flex: none;
  margin-left: 6px;
  padding: 0 4px;
  font-size: @font-tag;
  font-weight: 500;
  line-height: 16px;
  color: var(--accent);
  border: 1px solid color-mix(in srgb, currentColor 46%, transparent);
  border-radius: 3px;
}
.source {
  min-width: 0;
  color: var(--secondary);
  &:has(button) + .actions { --heart-hint-gap: calc(var(--song-source-width) + 6px); }
  > span { display: block; padding-left: 6px; .mixin-ellipsis-1(); }
  button {
    display: flex;
    gap: 7px;
    align-items: center;
    max-width: 100%;
    &:focus-visible, &[aria-expanded=true] { color: var(--accent); }
    span { .mixin-ellipsis-1(); }
    &::after {
      content: '';
      flex: none;
      width: 5px;
      height: 5px;
      border: solid currentColor;
      border-width: 0 1px 1px 0;
      transform: translateY(-20%) rotate(45deg);
    }
    &[aria-expanded=true]::after { transform: translateY(20%) rotate(225deg); }
  }
}
.heart { width: var(--song-action-size); justify-content: center; }
.shortcuts {
  opacity: 0;
  pointer-events: none;
  button { padding: 0; width: var(--song-action-size); display: grid; place-items: center; }
  &.always { opacity: 1; pointer-events: auto; }
}
.panel {
  padding: 0 var(--page-inset) 0 calc(var(--page-inset) + var(--song-number));
  background: color-mix(in srgb, var(--color-primary) 5%, transparent);
  button[aria-pressed=true] {
    font-weight: 600;
    color: var(--accent);
    background: var(--color-button-background);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 55%, transparent);
  }
  table { table-layout: fixed; overflow: visible; }
  td, th { vertical-align: middle; white-space: nowrap; }
  th {
    font-size: @font-secondary;
    font-weight: 500;
    line-height: 1.3;
    span { display: inline-block; max-width: 100%; vertical-align: middle; .mixin-ellipsis-1(); }
    div { display: flex; align-items: center; gap: 8px; }
    span:first-child { flex: none; }
    .album { color: var(--secondary); }
  }
  td {
    text-align: center;
    button { position: relative; display: block; margin: auto; }
  }
  .commands {
    button { display: inline-block; }
  }
  .browse button { color: var(--secondary); margin-left: 6px; }
}
.summary {
  height: var(--line);
  gap: 12px;
  color: var(--secondary);
  button { flex: none; color: var(--accent); }
  span { .mixin-ellipsis-1(); }
}
// 格式和码率在同一格内分两行显示，保留原按钮的点击区域。
.quality:is(:hover, :focus-visible) {
  width: min(90px, 100%);
  padding: 0 0 12px;
  line-height: 13px;
  .hint { display: block; }
}
.hint {
  position: absolute;
  display: none;
  pointer-events: none;
  left: 50%;
  transform: translateX(-50%);
  top: 50%;
  font-size: @font-tag;
  font-weight: normal;
}
</style>

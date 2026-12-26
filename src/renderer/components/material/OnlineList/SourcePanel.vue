<template>
  <section :id="panelId" :class="$style.panel" :aria-label="$t('search__song_source', { name: song.name })">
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
                {{ (release.cells.get(tier)?.length ?? 0) > 1 ? option.quality.toUpperCase() : tierName(tier) }}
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
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { useI18n } from '@renderer/plugins/i18n'
import type { SourceGroup } from '@renderer/store/search/music/groups'
import useSourceLabels, { sourceName, sourcePanelId, tiers } from './useSourceLabels'

const props = defineProps<{ group: SourceGroup, index: number, height: number }>()
defineEmits<{
  choose: [key: string]
  play: [song: LX.Music.MusicInfoOnline]
  download: [song: LX.Music.MusicInfoOnline]
}>()
const t = useI18n()
const { qualityName, tierName } = useSourceLabels()
const format = (quality: LX.Quality) => {
  if (quality === 'flac24bit') return 'FLAC · 24 bit'
  return quality.endsWith('k') ? 'MP3 · ' + quality.slice(0, -1) + ' kbps' : quality.toUpperCase()
}
const song = computed(() => props.group.selected.song)
const panelId = computed(() => sourcePanelId(props.index))
const status = computed(() => {
  const { choice, selected: { song, quality, album } } = props.group
  const selection = [sourceName(song.source), qualityName(quality), album].filter(Boolean).join(' · ')
  return t(choice ? 'search__chosen' : 'search__preferred', { selection })
})
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.panel {
  button { padding: 0 6px; }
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
  display: flex;
  align-items: center;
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

<template>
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
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import type { SourceGroup } from '@renderer/store/search/music/groups'
import useSourceLabels, { sourceName, sourcePanelId } from './useSourceLabels'

const props = defineProps<{ group: SourceGroup, index: number, expanded: boolean }>()
defineEmits<{ toggle: [] }>()
const t = useI18n()
const { qualityName } = useSourceLabels()
const song = computed(() => props.group.selected.song)
const panelId = computed(() => sourcePanelId(props.index))
const entry = computed(() => {
  const { count, selected, choice, releases } = props.group
  if (props.expanded) return t('history_collapse')
  if (choice) {
    const name = sourceName(selected.song.source).replace(/音[乐樂]$/, '')
    return name + ' · ' + qualityName(selected.quality)
  }
  if (count > 1) return t('search__source_count', { count })
  return t(releases.length > 1 ? 'search__releases' : 'search__quality')
})
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.source {
  min-width: 0;
  color: var(--secondary);
  > span { display: block; padding-left: 6px; .mixin-ellipsis-1(); }
  button {
    display: flex;
    padding: 0 6px;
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
</style>

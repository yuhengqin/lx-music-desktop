<template>
  <label :class="$style.control" @click.stop @dblclick.stop @contextmenu.stop>
    <span v-if="quality && (group.choice || quality !== '128k')" :class="$style.quality">{{ qualityName(quality) }}</span>
    <span :class="$style.count">{{ group.selected.song.source }} · {{ $t('search__source_count', { count: group.count }) }}</span>
    <select
      :aria-label="$t('search__song_source', { name: group.selected.song.name + ' · ' + group.selected.song.singer })" data-tip
      :value="group.choice" @change="change" @keydown.stop @keyup.stop
    >
      <option value="">
        {{ $t('search__auto_source') }} · {{ sourceName(group.automatic.song.source) }}
        {{ group.automatic.quality ? qualityName(group.automatic.quality) : '' }}
        {{ group.automatic.album ? ' · ' + group.automatic.album : '' }}
      </option>
      <option v-for="option in group.choices" :key="option.key" :value="option.key">
        {{ sourceName(option.song.source) }} · {{ option.quality ? qualityName(option.quality) : $t('search__browse_only') }}
        {{ option.album ? ' · ' + option.album : '' }}
      </option>
    </select>
  </label>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { sourceNames } from '@renderer/store'
import type { SourceGroup } from '@renderer/store/search/music/groups'

const props = defineProps<{ group: SourceGroup }>()
const emit = defineEmits<{ change: [choice: string] }>()
const quality = computed(() => props.group.selected.quality)
const sourceName = (source: LX.OnlineSource) => sourceNames.value[source]
const qualityName = (type: LX.Quality) => type === 'flac24bit' ? '24bit' : type.toUpperCase()
const change = (event: Event) => { emit('change', (event.target as HTMLSelectElement).value) }
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.control {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
  min-height: 24px;
  padding: 0 7px;
  margin-left: 4px;
  gap: 5px;
  border-radius: @form-radius;
  background-color: var(--color-button-background);
  color: var(--color-font);
  font-size: 11px;
  white-space: nowrap;
  &:hover, &:has(select:open) {
    background-color: var(--color-button-background-hover);
  }
  &::after {
    content: '';
    width: .42em;
    height: .42em;
    border: solid currentColor;
    border-width: 0 1.5px 1.5px 0;
    transform: translateY(-20%) rotate(45deg);
  }
  &:has(select:open)::after {
    transform: translateY(20%) rotate(225deg);
  }
}
.quality {
  font-weight: 600;
}
.count {
  font-variant-numeric: tabular-nums;
}
.control select, .control select::picker(select) {
  appearance: base-select;
  border: 0;
  border-radius: @form-radius;
  font-size: 12px;
}
.control select {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  padding: 0;
  background: transparent;
  color: transparent;
  cursor: pointer;
  &::picker-icon {
    content: none;
  }
  &::picker(select) {
    min-width: max-content;
    max-height: 308px;
    margin: 4px 0;
    padding: 4px;
    background-color: var(--color-content-background);
    box-shadow: 0 2px 10px rgba(0, 0, 0, .18);
  }
  &:focus-visible, option:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-primary) 55%, var(--color-font));
    outline-offset: -2px;
  }
  option {
    color: var(--color-font);
    min-height: 30px;
    padding: 0 8px;
    border-radius: @form-radius;
    cursor: pointer;
    &:checked {
      background-color: var(--color-button-background);
    }
    &:hover, &:focus-visible {
      background-color: var(--color-button-background-hover);
    }
  }
}
</style>

<template>
  <div :class="$style.actions" @keydown.space.stop @keyup.space.stop @keydown.enter.stop>
    <base-btn primary :class="$style.action" :disabled="disabled" @click="$emit('play')">
      <svg :class="$style.playIcon" aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
      {{ $t('list__play_all') }}
    </base-btn>
    <base-btn v-if="heart" :class="$style.action" :disabled="disabled || preparing" @click="$emit('heart')">
      <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-heart-mode" /></svg>
      {{ $t('heart_play') }}
    </base-btn>
    <div v-if="collectedList" :class="$style.collection">
      <span :class="$style.collected">
        <svg aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-collected" /></svg>
        {{ $t('list__collected') }}
      </span>
      <ListUpdateButton :list="collectedList" :disabled="disabled" />
    </div>
    <base-btn
      v-else-if="target" :class="$style.action"
      :disabled="disabled || collecting" :aria-busy="collecting || undefined"
      @click="$emit('collect')"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" :class="{ [$style.spin]: collecting }">
        <use :xlink:href="collecting ? '#icon-refresh' : '#icon-collect'" />
      </svg>
      {{ $t(collecting ? 'list__collecting' : 'list__collect') }}
    </base-btn>
  </div>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { preparing } from '@renderer/store/heartMode/state'
import { findCollectedSourceList, isCollectingSourceList } from '@renderer/store/list/collectSourceList'
import ListUpdateButton from './ListUpdateButton.vue'

const props = defineProps<{
  disabled?: boolean
  heart?: boolean
  target?: { source: LX.OnlineSource, sourceListId: string }
}>()
defineEmits<{ play: [], heart: [], collect: [] }>()

const collecting = computed(() => !!props.target && isCollectingSourceList(props.target.source, props.target.sourceListId))
const collectedList = computed(() => props.target && !collecting.value
  ? findCollectedSourceList(props.target.source, props.target.sourceListId)
  : undefined)
</script>

<style lang="less" module>
.actions {
  flex: none;
  max-width: 100%;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-content: center;
  align-items: center;
  gap: 8px;
  .action, .collected {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    font-size: 14px;
    white-space: nowrap;
    svg { width: 17px; height: 17px; }
  }
  .action {
    padding-inline: 12px;
    &[aria-busy=true] { opacity: 1; cursor: progress; }
    .playIcon { width: 14px; height: 14px; }
  }
  .collection {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-left: 4px;
  }
  .collected {
    color: var(--color-accent-text);
    font-weight: 500;
  }
}
@media (prefers-reduced-motion: no-preference) {
  .spin { animation: spin 1s linear infinite; }
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>

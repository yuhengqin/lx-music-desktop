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
    <ListCollectionButton v-if="target" :target="target" :disabled="disabled" @collect="$emit('collect')" />
  </div>
</template>

<script setup lang="ts">
import { preparing } from '@renderer/store/heartMode/state'
import ListCollectionButton from './ListCollectionButton.vue'

defineProps<{
  disabled?: boolean
  heart?: boolean
  target?: { source: LX.OnlineSource, sourceListId: string }
}>()
defineEmits<{ play: [], heart: [], collect: [] }>()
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
  .action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 32px;
    font-size: 14px;
    white-space: nowrap;
    padding-inline: 12px;
    svg { width: 17px; height: 17px; }
    .playIcon { width: 14px; height: 14px; }
  }
}
</style>

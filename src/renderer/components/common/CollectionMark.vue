<template>
  <span v-if="collecting || collected" :class="$style.mark">
    <svg
      role="img" :aria-label="label" :class="{ [$style.spin]: collecting }" viewBox="0 0 24 24"
    ><use :xlink:href="collecting ? '#icon-refresh' : '#icon-collected'" /></svg>
    <span v-if="showLabel" aria-hidden="true">{{ label }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import { findCollectedSourceList, isCollectingSourceList } from '@renderer/store/list/collectSourceList'

const props = defineProps<{ source: LX.OnlineSource, sourceListId: string, showLabel?: boolean }>()
const t = useI18n()
const collecting = computed(() => isCollectingSourceList(props.source, props.sourceListId))
const collected = computed(() => findCollectedSourceList(props.source, props.sourceListId))
const label = computed(() => t(collecting.value ? 'list__collecting' : 'list__collected'))
</script>

<style lang="less" module>
.mark {
  display: inline-flex;
  align-items: center;
  flex: none;
  color: var(--color-accent-text);
  gap: 4px;
  font-weight: 500;
  white-space: nowrap;
  svg { width: 16px; height: 16px; }
}
@media (prefers-reduced-motion: no-preference) {
  .spin { animation: spin 1s linear infinite; }
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>

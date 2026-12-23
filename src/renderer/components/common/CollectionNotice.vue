<template>
  <div role="status" :class="[$style.toast, { [$style.fullWidth]: isShowPlayerDetail }]">
    <span v-if="message">{{ message }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, watch, watchEffect } from '@common/utils/vueTools'
import { useRoute } from '@common/utils/vueRouter'
import { useI18n } from '@renderer/plugins/i18n'
import { collectionNotice, fetchingListStatus, userLists } from '@renderer/store/list/state'
import { isShowPlayerDetail } from '@renderer/store/player/state'

const route = useRoute()
const t = useI18n()
const message = computed(() => collectionNotice.value && t(collectionNotice.value.message))
const clear = () => { collectionNotice.value = undefined }

// 每次只展示最新一次写入的结果。翻页保留提示，切换列表或打开更新弹窗时收起。
watch(collectionNotice, (notice, _, cleanup) => {
  if (!notice) return
  const timer = setTimeout(clear, 2000)
  cleanup(() => { clearTimeout(timer) })
})
watch([() => route.path, () => route.query.source, () => route.query.id, () => route.query.boardId], clear)
watchEffect(() => {
  const list = collectionNotice.value?.list
  if (list && (fetchingListStatus[list.id] || !userLists.includes(list))) clear()
})
</script>

<style lang="less" module>
.toast {
  position: absolute;
  bottom: calc(var(--player-height) + 16px);
  inset-inline: var(--rail-size) 0;
  &.fullWidth {
    inset-inline-start: 0;
    bottom: calc(var(--detail-player-height) + 16px);
  }
  display: flex;
  justify-content: center;
  z-index: 11;
  pointer-events: none;
  span {
    padding: 9px 18px;
    border-radius: 8px;
    background-color: var(--color-font);
    color: var(--color-content-background);
    font-size: 14px;
    font-weight: 500;
    line-height: 20px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, .12);
  }
}
</style>

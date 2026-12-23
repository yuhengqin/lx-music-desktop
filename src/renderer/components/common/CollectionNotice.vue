<template>
  <div role="status" :class="$style.toast">
    <span v-if="visible">{{ message }}</span>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from '@common/utils/vueTools'
import { fetchingListStatus, userLists } from '@renderer/store/list/state'

const props = defineProps<{ list?: LX.List.UserListInfo, message: string }>()
const visible = ref(false)

// 只提示本次写入成功的列表，不在重进页面、更新或移除时重放。
watch(() => props.list, (list, _, cleanup) => {
  visible.value = !!list && userLists.includes(list) && !fetchingListStatus[list.id]
  if (!visible.value) return
  const timer = setTimeout(() => { visible.value = false }, 2000)
  cleanup(() => { clearTimeout(timer) })
})
watch(() => props.list && (fetchingListStatus[props.list.id] || !userLists.includes(props.list)), busyOrRemoved => {
  if (busyOrRemoved) visible.value = false
})
</script>

<style lang="less" module>
.toast {
  position: absolute;
  bottom: 16px;
  inset-inline: 0;
  display: flex;
  justify-content: center;
  z-index: 2;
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

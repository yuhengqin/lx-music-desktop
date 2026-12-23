<template>
  <base-btn
    :class="$style.update" :disabled="disabled" aria-haspopup="dialog"
    :aria-disabled="updating || undefined" :aria-busy="updating || undefined"
    @keydown.space.stop @keyup.space.stop @keydown.enter.stop
    @click.stop="!updating && promptSyncSourceList(list)"
  >
    {{ $t('lists__sync_action') }}
  </base-btn>
</template>

<script setup lang="ts">
import { computed } from '@common/utils/vueTools'
import { fetchingListStatus } from '@renderer/store/list/state'
import { promptSyncSourceList } from '@renderer/store/list/syncSourceList'

const props = defineProps<{ list: LX.List.UserListInfo, disabled?: boolean }>()
const updating = computed(() => !!fetchingListStatus[props.list.id])
</script>

<style lang="less" module>
button.update {
  flex: none;
  padding-inline: 12px;
  height: 32px;
  font-size: 14px;
  white-space: nowrap;
  &[aria-busy=true] { cursor: progress; }
}
</style>

<template>
  <button
    v-if="account.ready && id" type="button" :class="[$style.like, { [$style.compact]: compact }]"
    data-netease-like :aria-pressed="liked" :aria-label="label" data-tip :aria-description="unwrapMusicInfo(music).name"
    :aria-busy="busy" :aria-disabled="loadingLikes || !!savingLike"
    @click.stop="toggle" @dblclick.stop @keydown.enter.stop.prevent="toggle" @keydown.space.stop.prevent="toggle" @keyup.space.stop
  >
    <svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
      <path
        v-if="liked != null && savingLike !== id" :fill="liked ? 'currentColor' : 'none'"
        d="M12 20.5C9 18 2.3 13.7 2.3 8.1A5.35 5.35 0 0 1 12 5a5.35 5.35 0 0 1 9.7 3.1C21.7 13.7 15 18 12 20.5Z"
      />
      <path v-else fill="none" stroke-linecap="round" d="M20 11a8 8 0 1 0-2 6.3M16 10l4 1 1-4" />
    </svg>
  </button>
</template>

<script setup>
import { computed } from '@common/utils/vueTools'
import { account } from '@renderer/store/heartMode/account'
import { likedIds, likesError, loadingLikes, loadLikes, savingLike, toggleLike } from '@renderer/store/heartMode/likes'
import { seedId, unwrapMusicInfo } from '@renderer/utils/musicSdk/wy/heartMode'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'

const props = defineProps({ music: { type: Object, default: null }, compact: Boolean })
const t = useI18n()
const id = computed(() => seedId(props.music))
const liked = computed(() => likedIds.value?.has(id.value))
const busy = computed(() => loadingLikes.value || savingLike.value === id.value)
const label = computed(() => t(busy.value ? 'likes_syncing' : liked.value == null ? 'likes_refresh' : liked.value ? 'likes_remove' : 'likes_add'))
const toggle = async event => {
  if (event.repeat || event.detail > 1 || loadingLikes.value || savingLike.value) return
  if (!likedIds.value) {
    await loadLikes()
    if (likesError.value) void dialog(t('heart_' + likesError.value))
    return
  }
  const error = await toggleLike(props.music)
  if (error && error !== 'cancel') void dialog(t(error === 'unconfirmed' ? 'likes_unconfirmed' : 'heart_' + error))
}
</script>

<style lang="less" module>
button.like[data-netease-like] {
  flex: none;
  width: 24px;
  min-height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 4px;
  padding: 0;
  background: transparent;
  color: var(--color-font);
  cursor: pointer;
  opacity: .7;
  svg { width: 20px; height: 20px; }
  &.compact {
    margin-right: 3px;
    svg { width: 16px; height: 16px; }
  }
  &[aria-pressed=true] { color: #e44458; opacity: 1; }
  &:hover, &:focus-visible { opacity: 1; background: var(--color-primary-alpha-900); }
  &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
  &[aria-disabled=true] { cursor: progress; }
  &[aria-busy=true] { opacity: .5; }
}
</style>

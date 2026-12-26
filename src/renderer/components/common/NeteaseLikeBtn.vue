<template>
  <button
    v-if="visible" ref="button" type="button"
    :class="[$style.like, { [$style.compact]: compact, [$style.songRow]: songRow, [$style.unavailable]: !id && !busy }]"
    data-netease-like ignore-tip :aria-pressed="liked" :aria-label="label" :aria-description="song.name"
    :aria-busy="busy" :aria-disabled="disabled"
    @mouseenter="showHint" @focus="showHint" @mouseleave="leaveHint" @blur="leaveHint"
    @click.stop="toggle" @dblclick.stop @keydown.enter.stop.prevent="toggle" @keydown.space.stop.prevent="toggle" @keyup.space.stop
  >
    <svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
      <path
        v-if="(liked != null && savingLike !== id) || (!id && !busy)" :fill="liked ? 'currentColor' : 'none'"
        d="M12 20.5C9 18 2.3 13.7 2.3 8.1A5.35 5.35 0 0 1 12 5a5.35 5.35 0 0 1 9.7 3.1C21.7 13.7 15 18 12 20.5Z"
      />
      <path v-else fill="none" stroke-linecap="round" d="M20 11a8 8 0 1 0-2 6.3M16 10l4 1 1-4" />
    </svg>
    <span v-if="hintVisible" ref="hint" role="tooltip" popover="manual" :class="$style.reason">{{ reason }}</span>
  </button>
</template>

<script>
import { computed, ref, shallowRef, watch } from '@common/utils/vueTools'
import { findLikeMatch, indexLikedSongs, likeLookup, likeSearchPaused } from '@renderer/store/heartMode/likeMatch'
import { account, accountBusy, accountError, checkAccount } from '@renderer/store/heartMode/account'
import { cachedLikes, canShowLikes, likedIds, syncedLikeDetails, likesError, loadingLikes, loadLikes, offline, savingLike, toggleLike } from '@renderer/store/heartMode/likes'
import { seedId, unwrapMusicInfo } from '@renderer/utils/musicSdk/wy/heartMode'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'

// 只有最后操作的红心显示提示，悬停不移动键盘焦点。
const hintOwner = shallowRef()
const likedIndex = computed(() => indexLikedSongs(syncedLikeDetails.value))
/**
 * @param {ReturnType<typeof likeLookup>} item
 * @returns {item is Parameters<typeof findLikeMatch>[0]}
 */
const needsMatch = item => item != null && 'query' in item && !!item.query
</script>

<script setup>
const props = defineProps({
  music: {
    /** @type {import('vue').PropType<import('@renderer/utils/musicSdk/wy/heartMode').Music>} */
    type: Object,
    default: null,
  },
  compact: Boolean,
  songRow: Boolean,
  menuOpen: Boolean,
})
const t = useI18n()
const song = computed(() => props.music && unwrapMusicInfo(props.music))
const visible = computed(() => !!song.value && canShowLikes.value)
const local = computed(() => song.value?.source === 'local')
const lookup = computed(() => {
  if (!visible.value || local.value) return
  return song.value.source === 'wy' ? song.value : likeLookup(song.value, likedIndex.value)
})
const button = ref(null)
/** @type {import('vue').ShallowRef<LX.Music.MusicInfoOnline | undefined>} */
const matched = shallowRef()
const matchState = ref('pending')
const retry = ref(0)
const target = computed(() => needsMatch(lookup.value) ? matched.value : lookup.value)
const id = computed(() => seedId(target.value))

// 虚拟列表会预渲染屏幕外的歌曲。只为停留在视口内的行补查，换行、离线或退出时取消等待。
watch(lookup, () => {
  matched.value = undefined
  matchState.value = 'pending'
}, { flush: 'sync' })
const canSearch = computed(() => account.value.ready && !offline.value)
watch([lookup, button, canSearch, retry], ([item, element, online], _, cleanup) => {
  if (!element || !needsMatch(item) || !online || id.value) return
  let disposed = false
  let timer
  let controller
  const stop = () => {
    clearTimeout(timer)
    controller?.abort()
  }
  const observer = new IntersectionObserver(entries => {
    stop()
    if (disposed || !entries.at(-1).isIntersecting) return
    matchState.value = 'pending'
    timer = setTimeout(async() => {
      controller = new AbortController()
      const { signal } = controller
      const result = await findLikeMatch(item, signal)
      if (signal.aborted || item !== lookup.value) return
      matchState.value = result === 'failed' ? 'failed' : 'complete'
      if (result !== 'failed') matched.value = result
    }, 250)
  })
  observer.observe(element)
  cleanup(() => {
    disposed = true
    observer.disconnect()
    stop()
  })
})
const liked = computed(() => id.value ? likedIds.value?.has(id.value) : undefined)
const matching = computed(() => !id.value && needsMatch(lookup.value) && canSearch.value && matchState.value === 'pending')
const busy = computed(() => !!matching.value || (id.value ? loadingLikes.value || savingLike.value === id.value : false))
const matchFailed = computed(() => !id.value && matchState.value === 'failed' && canSearch.value)
const retryMatch = computed(() => matchFailed.value && !likeSearchPaused.value)
const retryAccount = computed(() => !account.value.ready && account.value.nickname != null && !accountBusy.value)
const disabled = computed(() => local.value || offline.value || (!account.value.ready && !retryAccount.value) ||
  (account.value.ready && !id.value && !retryMatch.value) || loadingLikes.value || !!savingLike.value)
const reason = computed(() => {
  if (local.value) return t('likes_local')
  if (offline.value) return t(id.value && cachedLikes.value ? 'likes_cached' : 'likes_offline')
  if (!account.value.ready) {
    if (accountBusy.value) return t('likes_syncing')
    if (retryAccount.value) return t(accountError.value === 'network' ? 'likes_network_retry' : 'likes_account_retry')
    return t('likes_cached')
  }
  if (matching.value) return t('likes_matching')
  if (matchFailed.value) return t(likeSearchPaused.value ? 'likes_match_paused' : 'likes_match_failed')
  if (!id.value) return t('likes_unmatched')
  if (busy.value) return t('likes_syncing')
  if (likesError.value) return t(likesError.value === 'network' ? 'likes_network_retry' : 'likes_sync_retry')
  if (liked.value == null || cachedLikes.value) return t('likes_refresh')
})
const hintId = Symbol('like-hint')
const hintVisible = computed(() => !props.menuOpen && hintOwner.value === hintId && !!reason.value)
const showHint = () => {
  if (!props.menuOpen) hintOwner.value = hintId
}
const hideHint = () => { if (hintOwner.value === hintId) hintOwner.value = undefined }
const leaveHint = event => {
  if (!event.currentTarget.matches(':hover, :focus-visible')) hideHint()
}
// 提示跟随按钮定位，避免被播放栏和下载列表的边界裁切。
const hint = ref(null)
watch(hint, (element, _, cleanup) => {
  if (!element) return
  element.showPopover({ source: button.value })
  const dismiss = event => {
    if (event.key !== 'Escape') return
    hideHint()
    event.stopPropagation()
  }
  document.addEventListener('keydown', dismiss, true)
  document.addEventListener('scroll', hideHint, true)
  cleanup(() => {
    document.removeEventListener('keydown', dismiss, true)
    document.removeEventListener('scroll', hideHint, true)
  })
}, { flush: 'post' })
const label = computed(() => reason.value ?? t(liked.value ? 'likes_remove' : 'likes_add'))
const toggle = async event => {
  if (event) showHint()
  if (event?.repeat || event?.detail > 1 || disabled.value || !visible.value) return
  if (retryAccount.value) return checkAccount(true)
  if (retryMatch.value) {
    retry.value++
    return
  }
  if (!id.value) return
  if (!likedIds.value || cachedLikes.value) return loadLikes()
  const error = await toggleLike(target.value)
  if (error && error !== 'cancel') void dialog(t(error === 'unconfirmed' ? 'likes_unconfirmed' : `heart_${error}`))
}
// 右键菜单沿用该行已经匹配的目标、禁用状态和重试逻辑。
defineExpose({ visible, label, disabled, activate: () => { void toggle() } })
</script>

<style lang="less" module>
button.like[data-netease-like] {
  flex: none;
  width: var(--playback-control-size, 1.5rem);
  min-height: var(--playback-control-size, 1.5rem);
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
  &[aria-disabled=true] { cursor: default; }
  &[aria-busy=true] { cursor: progress; opacity: .5; }
  &.songRow {
    width: var(--song-action-size);
    height: 28px;
    margin: 0;
    opacity: 1;
    color: var(--secondary);
    &[aria-pressed=true] { color: #e44458; }
    .reason {
      position-area: left;
      margin-right: var(--heart-hint-gap, 0px);
    }
  }
  &.unavailable { color: var(--color-font-label); opacity: 1; }
  &.unavailable svg { opacity: .55; }
}
.reason {
  position: fixed;
  inset: auto;
  position-area: top;
  margin: 0;
  border: none;
  pointer-events: none;
  width: max-content;
  max-width: 60vw;
  white-space: normal;
  padding: 6px 10px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--color-font);
  background: var(--color-content-background);
  box-shadow: 0 1px 6px rgba(0, 0, 0, .2);
}
</style>

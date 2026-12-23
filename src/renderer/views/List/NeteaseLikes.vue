<template>
  <section :class="$style.likes" :aria-label="$t('likes_title')" :aria-busy="loadingLikes || !!savingLike">
    <header :class="$style.header" @keydown.space.stop @keyup.space.stop @keydown.enter.stop>
      <h2>{{ $t('likes_title') }}<span v-if="likedIds"> · {{ likedIds.size }}</span></h2>
      <template v-if="account.ready">
        <base-btn primary :disabled="!likedSongs?.length" @click="play(0)">
          <svg aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
          {{ $t('list__play_all') }}
        </base-btn>
        <base-btn :disabled="!likedSongs?.length || preparing" @click="startHeart(null)">{{ $t('heart_play') }}</base-btn>
      </template>
      <base-btn v-else-if="cachedLikes || account.persistent || account.nickname != null || accountError === 'network'" :disabled="offline || accountBusy" @click="checkAccount(true)">
        {{ $t('heart_refresh') }}
      </base-btn>
      <base-btn v-else :disabled="accountBusy" @click="openLogin">{{ $t('heart_signIn') }}</base-btn>
    </header>
    <p role="status" :class="[$style.status, { [$style.empty]: !likedSongs?.length }]">{{ status }}</p>
    <material-online-list
      v-if="likedSongs?.length" ref="list" :class="$style.songs" :page="1" :limit="likedSongs.length"
      :total="likedSongs.length" :list="likedSongs" @play-list="play" @show-menu="$emit('show-menu')"
    />
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from '@common/utils/vueTools'
import { LIST_IDS } from '@common/constants'
import { useI18n } from '@renderer/plugins/i18n'
import { account, accountBusy, accountError, checkAccount, openLogin } from '@renderer/store/heartMode/account'
import { cachedLikes, likedIds, likedSongs, likesError, LIKES_VIEW, loadingLikes, loadLikes, offline, savingLike, viewingLikes } from '@renderer/store/heartMode/likes'
import { preparing } from '@renderer/store/heartMode/state'
import { startHeart } from '@renderer/core/player/heartMode'
import { playList } from '@renderer/core/player/action'
import { setTempList } from '@renderer/store/list/action'
import { useRefreshHandler } from '@renderer/utils/refreshView'

defineEmits(['show-menu'])
const t = useI18n()
const list = ref(null)
defineExpose({ hideMenu: () => list.value?.handleMenuClick() })

onMounted(() => {
  viewingLikes.value = true
  void loadLikes()
})
onBeforeUnmount(() => { viewingLikes.value = false })

useRefreshHandler({
  can: () => account.value.ready && !offline.value,
  busy: () => loadingLikes.value || !!savingLike.value || accountBusy.value,
  run: async() => { await loadLikes() },
})

const status = computed(() => {
  if (cachedLikes.value && (offline.value || (likesError.value ?? accountError.value) === 'network')) return t('likes_cached')
  if (offline.value && (account.value.ready || account.value.persistent)) return t('likes_offline')
  if (accountBusy.value || loadingLikes.value || savingLike.value) return t('likes_syncing')
  if (!account.value.ready) {
    if (accountError.value && accountError.value !== 'cancel') return t('heart_' + accountError.value)
    return t(account.value.nickname == null ? 'likes_login' : 'heart_unready')
  }
  if (likesError.value) return t('heart_' + likesError.value)
  if (likedIds.value?.size > likedSongs.value?.length) return t('likes_missing', { count: likedIds.value.size - likedSongs.value.length })
  return likedSongs.value?.length ? '' : t('likes_empty')
})

const play = async index => {
  const songs = likedSongs.value
  if (!account.value.ready || !songs?.[index]) return
  const revision = account.value.revision
  await setTempList(LIKES_VIEW, [...songs])
  if (account.value.ready && account.value.revision === revision) playList(LIST_IDS.TEMP, index)
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.likes {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  color: var(--color-font);
}
.header {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  padding: 8px var(--page-inset);
  gap: 8px;
  h2 {
    margin-right: auto;
    font-size: 20px;
    font-weight: 600;
    color: var(--color-song-title);
    span { font-size: @font-secondary; font-weight: 400; color: var(--color-caption); }
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    svg { width: 14px; height: 14px; }
    &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
  }
}
.status {
  font-size: 13px;
  line-height: 1.5;
  &:not(:empty) { padding: 4px var(--page-inset); }
  &.empty { margin: auto; text-align: center; }
}
.likes[aria-busy=true] .status:not(.empty) {
  position: absolute;
  clip-path: inset(50%);
}
.songs { flex: 1; min-height: 0; }
</style>

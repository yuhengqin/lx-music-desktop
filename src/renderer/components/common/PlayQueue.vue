<template>
  <transition :enter-from-class="$style.hidden" :leave-to-class="$style.hidden">
    <section
      v-if="queueOpen" id="play-queue" ref="panel" :aria-label="title" :class="[$style.panel, { [$style.detail]: isShowPlayerDetail }]"
      @keydown.stop @keyup.stop @contextmenu.prevent
    >
      <header>
        <div :class="$style.line">
          <h2>{{ title }}</h2>
          <span v-if="session">{{ $t('heart_remaining', { count: remaining(session, allowed) }) }}</span>
          <span v-else>{{ rows.length }}</span>
          <button v-if="!session && rows.length" :class="$style.end" :aria-label="$t('queue_more')" :aria-expanded="menu === 'queue'" @click="openMenu($event)">•••</button>
          <button ref="closeButton" :class="{ [$style.end]: session || !rows.length }" :aria-label="$t('btn_close')" @click="close">
            <svg :class="$style.removeIcon" viewBox="0 0 212.982 212.982"><use xlink:href="#icon-delete" /></svg>
          </button>
        </div>
        <div v-if="session || rows.length" :class="$style.line">
          <span :class="$style.caption" :title="source">{{ source }}</span>
          <button v-if="session" :disabled="preparing || session.replacing || accountBusy" @click="replenish(true)">
            {{ $t(!account.ready ? account.nickname ? 'heart_refresh' : 'heart_scan' : 'heart_replace') }}
          </button>
          <button v-else @click="locate">{{ $t('queue_locate') }}</button>
        </div>
        <p v-if="preparing || session?.loading || session?.error" role="status">
          {{ $t(preparing ? 'heart_preparing' : session.loading ? 'heart_loading' : 'heart_' + session.error) }}
        </p>
      </header>
      <div v-if="rows.length" :class="$style.list">
        <base-virtualized-list ref="list" :list="rows" key-name="key" :item-height="height" @scroll="hideMenu(false)">
          <template #default="{ item, index }">
            <div
              :class="[$style.row, { [$style.current]: item.current, [$style.selected]: selected === item.key,
                                     [$style.above]: over === index && !below, [$style.below]: over === index && below }]"
              :data-index="index" :aria-current="item.current || undefined" :draggable="index > currentIndex"
              @dragstart="drag($event, item)" @dragend="endDrag" @dragover.prevent="dragOver($event, index)" @drop.prevent="drop(item)"
              @contextmenu.stop.prevent="openMenu($event, item)" @keydown="navigate($event, index)"
            >
              <button
                :class="$style.song" :aria-pressed="selected === item.key" :title="item.song.name + ' · ' + item.song.singer"
                @click="selected = item.key" @dblclick="jumpQueue(item.key)" @keydown.enter.prevent="jumpQueue(item.key)"
              >
                <span :class="$style.number">
                  <svg v-if="item.current" viewBox="0 0 1024 1024" :aria-label="$t('heart_now')"><use xlink:href="#icon-play" /></svg>
                  <template v-else>{{ String(session ? index : index + 1).padStart(2, '0') }}</template>
                </span>
                <span :class="$style.info">
                  <span>{{ item.song.name }}</span>
                  <small>{{ item.song.singer }}</small>
                </span>
                <small v-if="item.item.isTempPlay || item.track?.recommended" :class="$style.badge">
                  {{ $t(item.item.isTempPlay ? 'heart_manual' : 'heart_recommended') }}
                </small>
              </button>
              <small :class="$style.duration">{{ item.song.interval || '–' }}</small>
              <div :class="$style.actions">
                <button :aria-label="$t('player__play')" @click="jumpQueue(item.key)">
                  <svg viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
                </button>
                <button :aria-label="$t('list__add_to')" @click="addSong(item)">
                  <svg viewBox="0 0 512 512"><use xlink:href="#icon-add-2" /></svg>
                </button>
                <button v-if="!item.current" :aria-label="$t('queue_remove')" @click="remove(item)">
                  <svg :class="$style.removeIcon" viewBox="0 0 212.982 212.982"><use xlink:href="#icon-delete" /></svg>
                </button>
                <button :aria-label="$t('heart_more') + ' · ' + item.song.name" @click="openMenu($event, item)">•••</button>
              </div>
            </div>
          </template>
        </base-virtualized-list>
      </div>
      <p v-else :class="$style.empty">{{ $t('queue_empty') }}</p>
      <footer v-if="rows.length" :class="$style.line">
        <template v-if="session">
          <button @click="locate">{{ $t('queue_locate') }}</button>
          <button :class="$style.end" @click="exitHeart()">{{ $t('heart_exit') }}</button>
        </template>
        <span v-else :class="$style.caption" :title="endStatus">{{ endStatus }}</span>
      </footer>
      <div v-if="menu" ref="menuEl" :class="$style.menu" :style="position" @keydown="menuKeys" @click="hideMenu()">
        <button v-if="menu === 'queue'" @click="clearPending">{{ $t('queue_clear') }}</button>
        <template v-else>
          <button v-if="!menu.current" @click="moveQueueRow(menu.key)">{{ $t('queue_next') }}</button>
          <button @click="addSong(menu)">{{ $t('list__add_to') }}</button>
          <button v-if="downloadable" @click="download = true">{{ $t('list__download') }}</button>
          <button v-if="musicSdk[actionSong.source]?.getMusicDetailPageUrl" @click="handleOpenMusicDetail(0)">{{ $t('list__source_detail') }}</button>
          <button :disabled="hasDislike(actionSong)" @click="dislike">{{ $t('list__dislike') }}</button>
          <button v-if="!menu.current" @click="remove(menu)">{{ $t('queue_remove') }}</button>
        </template>
      </div>
    </section>
  </transition>
  <common-list-add-modal v-model:show="add" :music-info="actionSong" />
  <common-download-modal v-model:show="download" :music-info="actionSong" />
</template>

<script setup>
import { computed, markRaw, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, watch } from '@common/utils/vueTools'
import { session, preparing } from '@renderer/store/heartMode/state'
import { account, accountBusy } from '@renderer/store/heartMode/account'
import { playInfo, isShowPlayerDetail } from '@renderer/store/player/state'
import { userLists } from '@renderer/store/list/state'
import { appSetting } from '@renderer/store/setting'
import { qualityList, isFullscreen } from '@renderer/store'
import { useI18n } from '@renderer/plugins/i18n'
import { getFontSizeWithScreen } from '@renderer/utils'
import { unwrapMusicInfo } from '@renderer/utils/musicSdk/wy/heartMode'
import musicSdk from '@renderer/utils/musicSdk'
import { hasDislike } from '@renderer/core/dislikeList'
import { allowed, exitHeart, replenish } from '@renderer/core/player/heartMode'
import { remaining } from '@renderer/core/player/heartQueue'
import { queueOpen, queuePlan, moveQueueRow, removeQueueRow, clearPending } from '@renderer/core/player/playQueue'
import { jumpQueue } from '@renderer/core/player'
import useMusicActions from '@renderer/components/material/OnlineList/useMusicActions'

const t = useI18n()
const panel = ref(null)
const list = ref(null)
const closeButton = ref(null)
const height = computed(() => Math.ceil((isFullscreen.value ? getFontSizeWithScreen() : appSetting['common.fontSize']) * 3.25))
const title = computed(() => t(session.value ? 'heart_queue' : 'queue_title'))
const source = computed(() => {
  if (session.value) return t('heart_seed', { name: unwrapMusicInfo(session.value.seed.musicInfo).name })
  const id = playInfo.playerListId
  const key = { default: 'list__name_default', love: 'list__name_love', download: 'queue_download', temp: 'queue_temp' }[id]
  const name = key ? t(key) : userLists.find(l => l.id === id)?.name
  return name ? t('queue_source', { name }) : t('heart_manual')
})
const plan = computed(queuePlan)
const rows = computed(() => plan.value.rows.map(row => markRaw({ ...row, song: unwrapMusicInfo(row.item.musicInfo) })))
const currentIndex = computed(() => rows.value.findIndex(r => r.current))
const endStatus = computed(() => {
  const next = plan.value.next
  if (!next) return t('queue_stop')
  if (!next.isTempPlay && !rows.value[currentIndex.value]?.item.isTempPlay && next.musicInfo.id === rows.value[currentIndex.value]?.item.musicInfo.id) return t('queue_repeat')
  return t('heart_next') + ' · ' + unwrapMusicInfo(next.musicInfo).name
})
let opener
const menu = shallowRef(null)
const menuEl = ref(null)
const position = ref({})
const selected = ref(null)
const actionSong = shallowRef(null)
const add = ref(false)
const download = ref(false)
const downloadable = computed(() => appSetting['download.enable'] && actionSong.value?.meta.qualitys?.some(q => qualityList.value[actionSong.value.source]?.includes(q.type)))
const { handleOpenMusicDetail, handleDislikeMusic } = useMusicActions({ props: { get list() { return [actionSong.value] } } })
const confirming = ref(false)
const dislike = async() => {
  confirming.value = true
  try {
    await handleDislikeMusic(0)
  } finally {
    confirming.value = false
  }
}
const addSong = row => {
  if (!menu.value) opener = document.activeElement
  actionSong.value = markRaw({ ...toRaw(row.song) })
  add.value = true
}
const locate = () => list.value?.scrollToIndex(Math.max(0, currentIndex.value - 2))
const focusRow = index => {
  const el = list.value?.dom_scrollContainer
  if (!el) return
  const top = index * height.value
  if (top < el.scrollTop || top + height.value > el.scrollTop + el.clientHeight) list.value.scrollToIndex(index, -height.value)
  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.querySelector('[data-index="' + index + '"] button')?.focus({ preventScroll: true })
  }))
}
watch([add, download, confirming], ([adding, downloading, disliking]) => {
  if (!adding && !downloading && !disliking) {
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    return
  }
  requestAnimationFrame(() => {
    const modal = document.querySelector('#root > [data-lx-modal]:last-child')
    modal?.querySelector('button:enabled')?.focus()
  })
})
const remove = row => {
  const index = rows.value.findIndex(r => r.key === row.key)
  removeQueueRow(row.key)
  focusRow(Math.min(index, rows.value.length - 1))
}
const navigate = (event, index) => {
  const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.value.length - 1 }[event.key]
  if (to == null) return
  event.preventDefault()
  if (to < 0 || to >= rows.value.length) return
  if (event.altKey && index > currentIndex.value && to > currentIndex.value) {
    moveQueueRow(rows.value[index].key, rows.value[to].key, to > index)
  }
  focusRow(to)
}

const dragging = ref(null)
const over = ref(-1)
const below = ref(false)
const drag = (event, row) => {
  dragging.value = row.key
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('application/x-lx-queue', 'move')
}
const dragOver = (event, index) => {
  over.value = dragging.value && index > currentIndex.value ? index : -1
  event.dataTransfer.dropEffect = over.value === -1 ? 'none' : 'move'
  const rect = event.currentTarget.getBoundingClientRect()
  below.value = event.clientY > rect.top + rect.height / 2
}
const endDrag = () => {
  dragging.value = null
  over.value = -1
}
const drop = row => {
  if (dragging.value && over.value >= 0) moveQueueRow(dragging.value, row.key, below.value)
  endDrag()
}

const hideMenu = (restore = true) => {
  if (!menu.value) return
  menu.value = null
  if (restore && opener?.isConnected) opener.focus({ preventScroll: true })
}
const openMenu = async(event, row) => {
  opener = event.currentTarget.closest('[data-index]')?.querySelector('button') ?? event.currentTarget
  if (row) {
    actionSong.value = row.song
    selected.value = row.key
  }
  menu.value = row ?? 'queue'
  const rect = event.currentTarget.getBoundingClientRect()
  const x = event.type === 'contextmenu' ? event.clientX : rect.right
  const y = event.type === 'contextmenu' ? event.clientY : rect.bottom
  await nextTick()
  if (!menuEl.value) return
  const bounds = panel.value.getBoundingClientRect()
  position.value = {
    left: Math.max(4, Math.min(x - bounds.left, bounds.width - menuEl.value.offsetWidth - 6)) + 'px',
    top: Math.max(4, Math.min(y - bounds.top, bounds.height - menuEl.value.offsetHeight - 6)) + 'px',
  }
  menuEl.value.querySelector('button:enabled')?.focus({ preventScroll: true })
}
const menuKeys = event => {
  if (event.key === 'Tab') {
    hideMenu()
    return
  }
  if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const buttons = [...menuEl.value.querySelectorAll('button:enabled')]
  const index = buttons.indexOf(document.activeElement)
  buttons[(index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length].focus()
}
const close = () => {
  queueOpen.value = false
  const parent = isShowPlayerDetail.value ? '[data-detail-controls]' : '#player'
  document.querySelector(parent + ' [data-queue-trigger]')?.focus()
}
const outside = event => {
  if (menu.value) {
    if (menuEl.value?.contains(event.target)) return
    hideMenu(false)
    return
  }
  if (panel.value?.contains(event.target) || event.target.closest('#player, [data-detail-controls], [data-lx-modal], #root > [aria-hidden="false"]')) return
  queueOpen.value = false
}
const escape = event => {
  if (event.key !== 'Escape') return
  const top = [...document.querySelectorAll('#root > [data-lx-modal]')].at(-1)
  if (top) {
    if (top.querySelector('[role=dialog]')) return
    event.stopImmediatePropagation()
    if (add.value || download.value) top.querySelector('header button')?.click()
    else if (confirming.value) top.querySelector('footer button')?.click()
    return
  }
  if (document.querySelector('#root > [aria-hidden="false"]')) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (menu.value) hideMenu()
  else close()
}
const unbind = () => {
  document.removeEventListener('click', outside, true)
  window.removeEventListener('keydown', escape, true)
}
watch(queueOpen, async show => {
  hideMenu(false)
  endDrag()
  selected.value = null
  if (!show) {
    unbind()
    return
  }
  document.addEventListener('click', outside, true)
  window.addEventListener('keydown', escape, true)
  await nextTick()
  locate()
  closeButton.value?.focus()
})
watch(() => queueOpen.value && rows.value, items => {
  if (!items) return
  if (selected.value && !items.some(row => row.key === selected.value)) selected.value = null
  if (menu.value?.key && !items.some(row => row.key === menu.value.key && row.current === menu.value.current)) hideMenu(false)
  if (dragging.value && !plan.value.pending.some(row => row.key === dragging.value)) endDrag()
})
watch(session, async() => {
  if (!queueOpen.value) return
  hideMenu(false)
  endDrag()
  selected.value = null
  await nextTick()
  locate()
})
onBeforeUnmount(unbind)
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.panel {
  position: absolute;
  z-index: 10;
  top: @height-toolbar + 6px;
  right: 12px;
  bottom: @height-player + 8px;
  width: min(360px, calc(100% - 24px));
  display: flex;
  flex-direction: column;
  color: var(--color-font);
  background-color: var(--color-content-background);
  box-shadow: 0 3px 20px rgba(0, 0, 0, .18);
  border-radius: 10px;
  font-size: 13px;
  transition: opacity .16s ease, transform .16s ease;
  &.detail { bottom: 104px; }
  &.hidden { opacity: 0; transform: translateX(10px); pointer-events: none; }
  header { padding: 12px 12px 8px 18px; border-bottom: 1px solid var(--color-primary-alpha-800); }
  h2 { font-size: 17px; font-weight: bold; }
  p { line-height: 1.5; }
  button {
    display: flex;
    align-items: center;
    justify-content: center;
    color: inherit;
    background: transparent;
    border: 0;
    border-radius: 5px;
    min-height: 28px;
    min-width: 28px;
    padding: 0 5px;
    cursor: pointer;
    font: inherit;
    &:hover:not(:disabled) { background: var(--color-primary-alpha-800); }
    &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
    &:disabled { opacity: .5; cursor: default; }
  }
  svg { width: 15px; height: 15px; fill: currentColor; }
  header svg, .actions .removeIcon { width: 11px; height: 11px; }
}
.line {
  display: flex;
  align-items: center;
  gap: 6px;
  > span { font-size: 12px; }
}
.end { margin-left: auto; }
.caption { flex: 1; min-width: 0; .mixin-ellipsis-1(); }
.list { flex: 1; min-height: 0; padding: 4px 6px; }
.row {
  position: relative;
  display: flex;
  align-items: center;
  height: 100%;
  border-radius: 6px;
  padding: 0 10px 0 5px;
  &:hover, &:focus-within, &.selected { background: var(--color-primary-alpha-900); }
  &.current {
    background: var(--color-primary-alpha-800);
    font-weight: bold;
    .number { color: var(--color-primary); }
  }
  &.selected { box-shadow: inset 3px 0 var(--color-primary); }
  &[draggable="true"] { -webkit-user-drag: element; }
  &.above { box-shadow: inset 0 2px var(--color-primary); }
  &.below { box-shadow: inset 0 -2px var(--color-primary); }
  .song {
    flex: 1;
    min-width: 0;
    height: 100%;
    text-align: left;
    gap: 8px;
    &:hover:not(:disabled) { background: transparent; }
  }
  .actions { display: none; }
  &:hover, &:focus-within {
    .actions { display: flex; }
    .duration, .badge { display: none; }
  }
}
.number, .duration { font-size: 12px; font-variant-numeric: tabular-nums; }
.number { min-width: 24px; text-align: center; }
.duration { margin: 0 8px; }
.info {
  flex: 1;
  min-width: 0;
  line-height: 1.5;
  > * { display: block; .mixin-ellipsis-1(); }
  small { font-size: 12px; font-weight: normal; opacity: .76; }
}
.badge { font-size: 11px; background: var(--color-primary-alpha-900); padding: 2px 4px; border-radius: 4px; }
.panel footer { min-height: 38px; padding: 0 14px; border-top: 1px solid var(--color-primary-alpha-800); }
.empty { text-align: center; margin: auto; padding: 20px; }
.menu {
  position: absolute;
  display: flex;
  flex-direction: column;
  padding: 4px;
  background: var(--color-content-background);
  border-radius: 6px;
  box-shadow: 0 1px 10px rgba(0, 0, 0, .22);
  max-height: 90%;
  overflow: auto;
  button { min-height: 32px; justify-content: flex-start; padding: 0 12px; }
}
@media (prefers-reduced-motion: reduce) {
  .panel { transition: none; }
}
</style>

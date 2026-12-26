<template>
  <transition :enter-from-class="$style.hidden" :leave-to-class="$style.hidden">
    <section
      v-if="queueOpen" id="play-queue" ref="panel" ignore-tip :aria-label="title" :class="[$style.panel, { [$style.detail]: isShowPlayerDetail }]"
      @keydown="handlePanelKeyDown" @keyup.stop @contextmenu.prevent="hideTip"
      @mousemove="hoverTip" @mouseleave="hideTip" @pointerdown.capture="hideTip" @click.capture="hideTip"
    >
      <header>
        <div :class="$style.line">
          <h2>{{ title }}</h2>
          <span v-if="session">{{ $t('heart_remaining', { count: remaining(session, allowed) }) }}</span>
          <span v-else-if="ready">{{ pages.total }}</span>
          <span v-else-if="loading" role="status">{{ $t('loading') }}</span>
          <button
            v-if="!session" :class="[$style.end, $style.clear]" :disabled="!pages.total" aria-haspopup="dialog"
            @click="confirmClear = true"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 6h18M9 6V3h6v3M5 6l1 14q0 1 1 1h10q1 0 1-1l1-14M10 10v7m4-7v7" />
            </svg>
            {{ $t('queue_clear') }}
          </button>
          <button ref="closeButton" :class="{ [$style.end]: session }" :aria-label="$t('btn_close')" @click="close">
            <svg :class="$style.removeIcon" viewBox="0 0 212.982 212.982"><use xlink:href="#icon-delete" /></svg>
          </button>
        </div>
        <div v-if="session || pages.total" :class="$style.line">
          <span :class="$style.caption" data-queue-tip>{{ source }}</span>
          <button v-if="session" :disabled="preparing || session.replacing || accountBusy" @click="replenish(true)">
            {{ $t(!account.ready ? account.nickname ? 'heart_refresh' : 'heart_scan' : 'heart_replace') }}
          </button>
        </div>
        <p v-if="preparing || session?.loading || session?.error" role="status">
          {{ $t(preparing ? 'heart_preparing' : session.loading ? 'heart_loading' : `heart_${session.error}`) }}
        </p>
        <button v-if="failed" @click="retry">{{ $t('list__load_failed') }} · {{ $t('retry') }}</button>
      </header>
      <div v-if="pages.total" :class="$style.list">
        <base-virtualized-list ref="list" :pages="pages" :aria-busy="loading" key-name="key" :item-height="height" @scroll="hideTip(); hideMenu(false)">
          <template #default="{ item, index }">
            <div
              :class="[$style.row, { [$style.current]: item.current, [$style.selected]: selected === item.key,
                                     [$style.above]: over === index && !below, [$style.below]: over === index && below }]"
              :data-index="index" :aria-current="item.current || undefined" :draggable="index > currentIndex"
              @dragstart="drag($event, item)" @dragend="endDrag" @dragover.prevent="dragOver($event, index)" @drop.prevent="drop(item)"
              @contextmenu.stop.prevent="openMenu($event, item)" @keydown="navigate($event, index)"
            >
              <button
                :class="$style.play" :aria-label="$t('player__play')" :aria-description="item.current ? $t('heart_now') + ' · ' + item.song.name : item.song.name"
                @click="jumpQueue(item.key)"
              >
                <span v-if="!item.current" :class="$style.number">{{ String(session ? index : index + 1).padStart(2, '0') }}</span>
                <svg aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
              </button>
              <button
                :class="$style.song" :aria-pressed="selected === item.key"
                @click="selected = item.key" @dblclick="jumpQueue(item.key)" @keydown.enter.prevent="jumpQueue(item.key)"
              >
                <span :class="$style.info">
                  <span data-queue-tip>{{ item.song.name }}</span>
                  <small data-queue-tip>{{ item.song.singer }}</small>
                </span>
              </button>
              <small :class="$style.duration">{{ item.song.interval || '–' }}</small>
              <div :class="$style.actions">
                <common-netease-like-btn :music="item.song" compact :menu-open="!!menu" />
                <button :aria-label="$t('list__collect')" @click="addSong(item)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-collect" /></svg>
                </button>
                <button v-if="!item.current" :aria-label="$t('queue_remove')" @click="remove(item)">
                  <svg :class="$style.removeIcon" viewBox="0 0 212.982 212.982"><use xlink:href="#icon-delete" /></svg>
                </button>
                <button
                  :aria-label="$t('heart_more') + ' · ' + item.song.name" :aria-expanded="menu?.key === item.key && !menu.context"
                  @click="openMenu($event, item)"
                >•••</button>
              </div>
            </div>
          </template>
        </base-virtualized-list>
      </div>
      <div v-else-if="ready && !preparing && !session && !failed" :class="$style.empty">
        <svg viewBox="0 0 48 48" aria-hidden="true">
          <path d="M18 34V12l21-5v22M18 19l21-5" />
          <ellipse cx="12" cy="35" rx="6" ry="5" />
          <ellipse cx="33" cy="30" rx="6" ry="5" />
        </svg>
        <p role="status">{{ $t('queue_empty') }}</p>
        <button ref="discoverButton" @click="discover">{{ $t('queue_discover') }}</button>
      </div>
      <footer v-if="session && pages.total" :class="$style.line">
        <button :class="$style.end" @click="exitHeart()">{{ $t('heart_exit') }}</button>
      </footer>
      <div v-if="menu" ref="menuEl" tabindex="-1" :class="$style.menu" :style="position" @keydown="menuKeys" @click="hideMenu()">
        <button v-if="menu.context" @click="jumpQueue(menu.key)">{{ $t('player__play') }}</button>
        <button v-if="!menu.current" @click="moveQueueRow(menu.key)">{{ $t('queue_next') }}</button>
        <button v-if="menu.context" @click="addSong(menu)">{{ $t('list__collect') }}</button>
        <button v-if="downloadable" @click="download = true">{{ $t('list__download') }}</button>
        <button v-if="musicSdk[actionSong.source]?.getMusicDetailPageUrl" @click="handleOpenMusicDetail(actionSong)">{{ $t('list__source_detail') }}</button>
        <button :class="$style.dislike" :disabled="hasDislike(actionSong)" @click="dislike">{{ $t('list__dislike') }}</button>
        <button v-if="menu.context && !menu.current" @click="remove(menu)">{{ $t('queue_remove') }}</button>
      </div>
      <div v-if="tip" role="tooltip" :class="$style.tip" :style="tip.position" @mousemove.stop>{{ tip.text }}</div>
    </section>
  </transition>
  <HeartDialog
    :show="confirmClear" :title="$t('queue_clear_prompt')" width="300px"
    @close="confirmClear = false" @after-leave="discoverButton?.focus()"
  >
    <h3 :class="$style.question">{{ $t('queue_clear_prompt') }}</h3>
    <div :class="$style.choices">
      <base-btn @click="confirmClear = false">{{ $t('btn_cancel') }}</base-btn>
      <base-btn :class="$style.danger" @click="clear">{{ $t('queue_confirm') }}</base-btn>
    </div>
  </HeartDialog>
  <common-list-add-modal v-model:show="add" :music-info="actionSong" />
  <common-download-modal v-model:show="download" :music-info="actionSong" />
</template>

<script setup>
import { computed, markRaw, nextTick, onBeforeUnmount, ref, shallowRef, toRaw, watch } from '@common/utils/vueTools'
import { useRouter } from '@common/utils/vueRouter'
import HeartDialog from './HeartDialog.vue'
import { session, preparing } from '@renderer/store/heartMode/state'
import { account, accountBusy } from '@renderer/store/heartMode/account'
import { playInfo, isShowPlayerDetail } from '@renderer/store/player/state'
import { setShowPlayerDetail } from '@renderer/store/player/action'
import { getSongListSetting } from '@renderer/utils/data'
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
import { useQueueWindow } from '@renderer/core/player/queueWindow'
import { queueOpen, moveQueueRow, removeQueueRow } from '@renderer/core/player/playQueue'
import { clearPlayQueue, jumpQueue } from '@renderer/core/player'
import useMusicActions from '@renderer/components/material/SongTable/useMusicActions'

const t = useI18n()
const router = useRouter()
const panel = ref(null)
const list = ref(null)
const closeButton = ref(null)
const discoverButton = ref(null)
const confirmClear = ref(false)
const height = computed(() => Math.ceil((isFullscreen.value ? getFontSizeWithScreen() : appSetting['common.fontSize']) * 3.25))
const title = computed(() => t(session.value ? 'heart_queue' : 'queue_title'))
const source = computed(() => {
  if (session.value) return t('heart_seed', { name: unwrapMusicInfo(session.value.seed.musicInfo).name })
  const id = playInfo.playerListId
  const key = { default: 'list__name_default', love: 'list__name_love', download: 'queue_download', temp: 'queue_temp' }[id]
  const name = key ? t(key) : userLists.find(l => l.id === id)?.name
  return name ? t('queue_source', { name }) : t('heart_manual')
})
const { pages, view, resolveSong, loading, ready, failed, retry } = useQueueWindow()
const currentIndex = computed(() => view.value.currentIndex)
const clear = () => {
  if (!confirmClear.value) return
  confirmClear.value = false
  clearPlayQueue()
  setShowPlayerDetail(false)
}
const discover = async() => {
  setShowPlayerDetail(false)
  close()
  if (router.currentRoute.value.name === 'SongList') return
  const { source, tagId, sortId } = await getSongListSetting()
  await router.push({ name: 'SongList', query: { source, tagId, sortId, page: '1' } })
}
let opener
const menu = shallowRef(null)
const menuEl = ref(null)
const position = ref({})
const selected = ref(null)
const actionSong = shallowRef(null)
const add = ref(false)
const download = ref(false)
const downloadable = computed(() => appSetting['download.enable'] && actionSong.value?.meta.qualitys?.some(q => qualityList.value[actionSong.value.source]?.includes(q.type)))
const { handleOpenMusicDetail, handleDislikeMusic } = useMusicActions()
const confirming = ref(false)
const dislike = async() => {
  confirming.value = true
  try {
    await handleDislikeMusic(actionSong.value, undefined)
  } finally {
    confirming.value = false
  }
}
let actionToken = 0
const addSong = async row => {
  if (!menu.value) opener = document.activeElement
  const token = ++actionToken
  const song = row === menu.value ? actionSong.value : await resolveSong(row.key)
  if (!song || token !== actionToken) return
  actionSong.value = markRaw({ ...toRaw(song) })
  add.value = true
}
let locating = false
const locate = () => {
  locating = !ready.value
  if (!locating) list.value?.scrollToIndex(Math.max(0, currentIndex.value - 2))
}
watch(ready, async value => {
  if (value && queueOpen.value && locating) {
    await nextTick()
    locate()
  }
})
let stopFocus
const focusRow = index => {
  stopFocus?.()
  const el = list.value?.dom_scrollContainer
  const key = view.value.keyAt(index)
  if (!el || !key) return
  const top = index * height.value
  if (top < el.scrollTop || top + height.value > el.scrollTop + el.clientHeight) list.value.scrollToIndex(index, -height.value)
  const focus = () => {
    if (!queueOpen.value || view.value.keyAt(index) !== key) return
    el.querySelector('[data-index="' + index + '"] button[aria-pressed]')?.focus({ preventScroll: true })
  }
  if (pages.value.get(index)) requestAnimationFrame(focus)
  else {
    el.focus({ preventScroll: true })
    stopFocus = watch(() => pages.value.get(index), row => {
      if (!row) return
      stopFocus()
      if (document.activeElement === el) focus()
    }, { flush: 'post' })
  }
}
watch([add, download, confirming], ([adding, downloading, disliking]) => {
  if (!adding && !downloading && !disliking) {
    if (opener?.isConnected) opener.focus({ preventScroll: true })
    return
  }
  requestAnimationFrame(() => {
    const modal = document.querySelector('#root > [data-lx-modal]:last-child')
    const button = modal?.querySelector('button:enabled')
    if (button instanceof HTMLButtonElement) button.focus()
  })
})
const remove = row => {
  const index = view.value.indexOf(row.key)
  removeQueueRow(row.key)
  focusRow(Math.min(index, pages.value.total - 1))
}
const navigate = (event, index) => {
  const to = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: pages.value.total - 1 }[event.key]
  if (to == null) return
  event.preventDefault()
  if (to < 0 || to >= pages.value.total) return
  if (event.altKey && index > currentIndex.value && to > currentIndex.value) {
    moveQueueRow(view.value.keyAt(index), view.value.keyAt(to), to > index)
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

// 队列用独立的悬停计时，避免全局提示从父节点取到面板名称或在点击后再次弹出。
const tip = shallowRef(null)
let tipTarget = null
let tipTimer
const hideTip = () => {
  clearTimeout(tipTimer)
  tipTarget = null
  tip.value = null
}
const hoverTip = event => {
  if (tip.value?.anchor.contains(event.target)) return
  const target = event.target.closest('[data-queue-tip]')
  if (target === tipTarget) return
  hideTip()
  if (!target || event.buttons || menu.value || dragging.value) return
  tipTarget = target
  tipTimer = setTimeout(() => {
    if (!target.isConnected || !target.matches(':hover')) return
    if (target.scrollWidth <= target.clientWidth) return
    // 两行文本共用歌曲按钮的边界，展开长歌手名时不遮住歌名和行内操作。
    const anchor = target.closest('button') ?? target
    const bounds = panel.value.getBoundingClientRect()
    const rect = anchor.getBoundingClientRect()
    const above = rect.top - bounds.top > bounds.bottom - rect.bottom
    const left = rect.left - bounds.left
    const right = bounds.right - rect.right
    const inset = Math.min(left, right)
    tip.value = {
      anchor,
      text: anchor === target ? target.textContent : [...anchor.querySelectorAll('[data-queue-tip]')]
        .filter(el => el.scrollWidth > el.clientWidth).map(el => el.textContent).join('\n'),
      position: {
        [above ? 'bottom' : 'top']: (above ? bounds.bottom - rect.top : rect.bottom - bounds.top) + 'px',
        [right < left ? 'right' : 'left']: inset + 'px',
        maxWidth: bounds.width - inset - 8 + 'px',
      },
    }
  }, 800)
}

const hideMenu = (restore = true) => {
  actionToken++
  if (!menu.value) return
  menu.value = null
  if (restore && opener?.isConnected) opener.focus({ preventScroll: true })
}
const openMenu = async(event, row) => {
  hideTip()
  const context = event.type === 'contextmenu'
  opener = context ? event.currentTarget.querySelector('button[aria-pressed]') : event.currentTarget
  const token = ++actionToken
  const rect = event.currentTarget.getBoundingClientRect()
  const x = context ? event.clientX : rect.right
  const y = context ? event.clientY : rect.bottom
  const song = await resolveSong(row.key)
  if (!song || token !== actionToken || !opener?.isConnected) return
  actionSong.value = song
  selected.value = row.key
  menu.value = { ...row, context }
  await nextTick()
  if (!menuEl.value) return
  const bounds = panel.value.getBoundingClientRect()
  position.value = {
    left: Math.max(4, Math.min(x - bounds.left, bounds.width - menuEl.value.offsetWidth - 6)) + 'px',
    top: Math.max(4, Math.min(y - bounds.top, bounds.height - menuEl.value.offsetHeight - 6)) + 'px',
  }
  const first = menuEl.value.querySelector('button:enabled') ?? menuEl.value
  first.focus({ preventScroll: true })
}
const menuKeys = event => {
  if (event.key === 'Tab') {
    hideMenu()
    return
  }
  if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
  event.preventDefault()
  const buttons = [...menuEl.value.querySelectorAll('button:enabled')]
  if (!buttons.length) return
  const index = buttons.indexOf(document.activeElement)
  buttons[(index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length].focus()
}
const close = () => {
  queueOpen.value = false
  const parent = isShowPlayerDetail.value ? '[data-detail-controls]' : '#player'
  const trigger = document.querySelector(parent + ' [data-queue-trigger]')
  if (trigger instanceof HTMLButtonElement) trigger.focus()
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
const handlePanelKeyDown = event => {
  // 捕获阶段让给上层浮窗的 Esc 仍需冒泡到详情页，即使焦点留在队列。
  if (event.key === 'Escape' && isShowPlayerDetail.value) return
  event.stopPropagation()
  hideTip()
}
const escape = event => {
  if (event.key !== 'Escape') return
  const top = [...document.querySelectorAll('#root > [data-lx-modal]')].at(-1)
  if (top) {
    if (isShowPlayerDetail.value || top.querySelector('[role=dialog]')) return
    event.stopImmediatePropagation()
    const dismiss = add.value || download.value ? top.querySelector('header button')
      : confirming.value ? top.querySelector('footer button') : null
    if (dismiss instanceof HTMLButtonElement) dismiss.click()
    return
  }
  if (document.querySelector('#root > [aria-hidden="false"]')) return
  // 红心自行处理 Esc，先收起原因提示，再关闭队列。
  if (panel.value?.querySelector('[data-netease-like] [role=tooltip]')) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (tip.value) hideTip()
  else if (menu.value) hideMenu()
  else close()
}
const unbind = () => {
  actionToken++
  stopFocus?.()
  hideTip()
  window.removeEventListener('blur', hideTip)
  window.removeEventListener('resize', hideTip)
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
  window.addEventListener('blur', hideTip)
  window.addEventListener('resize', hideTip)
  document.addEventListener('click', outside, true)
  window.addEventListener('keydown', escape, true)
  await nextTick()
  locate()
  closeButton.value?.focus()
})
watch(() => queueOpen.value && view.value, plan => {
  hideTip()
  if (!plan?.total || session.value) confirmClear.value = false
  if (!plan) return
  if (selected.value && plan.indexOf(selected.value) < 0) selected.value = null
  if (menu.value) hideMenu(false)
  if (dragging.value && plan.indexOf(dragging.value) <= plan.currentIndex) endDrag()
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
  top: calc(var(--toolbar-height) + 6px);
  right: 12px;
  bottom: calc(var(--player-height) + 8px);
  width: min(360px, calc(100% - 24px));
  display: flex;
  flex-direction: column;
  color: var(--color-font);
  background-color: var(--color-content-background);
  box-shadow: 0 3px 20px rgba(0, 0, 0, .18);
  border-radius: 10px;
  font-size: 13px;
  transition: opacity .16s ease, transform .16s ease;
  &.detail { bottom: calc(var(--detail-player-height) + 8px); }
  &.hidden { opacity: 0; transform: translateX(10px); pointer-events: none; }
  header { padding: 12px 12px 8px 18px; border-bottom: 1px solid var(--color-primary-alpha-800); }
  h2 { font-size: 18px; font-weight: 600; }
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
  .removeIcon { width: 11px; height: 11px; }
  .clear svg, .empty svg {
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  button.clear {
    gap: 4px;
    margin-right: 6px;
    padding: 0 8px;
    color: color-mix(in srgb, var(--color-font) 80%, transparent);
    &:hover:not(:disabled) {
      color: color-mix(in srgb, @red-500 60%, var(--color-font));
      background: fade(@red-500, 10%);
    }
  }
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
    .play { color: var(--color-primary); }
  }
  &.selected { box-shadow: inset 3px 0 var(--color-primary); }
  &[draggable="true"] { -webkit-user-drag: element; }
  &.above { box-shadow: inset 0 2px var(--color-primary); }
  &.below { box-shadow: inset 0 -2px var(--color-primary); }
  .play {
    position: relative;
    min-width: 34px;
    padding: 0 2px;
    svg { position: absolute; display: none; }
  }
  &.current .play svg { display: block; }
  .song {
    flex: 1;
    min-width: 0;
    height: 100%;
    padding-left: 3px;
    text-align: left;
    &:hover:not(:disabled) { background: transparent; }
  }
  .actions { display: none; }
  &:hover, &:focus-within, &:has([aria-expanded="true"]) {
    .number { visibility: hidden; }
    .play svg { display: block; }
    .actions { display: flex; }
    .duration { display: none; }
  }
}
.number, .duration { font-size: 12px; font-variant-numeric: tabular-nums; }
.duration { margin: 0 8px; }
.info {
  flex: 1;
  min-width: 0;
  line-height: 1.5;
  > * { display: block; .mixin-ellipsis-1(); }
  small { font-size: 12px; font-weight: normal; opacity: .76; }
}
.panel footer { min-height: 38px; padding: 0 14px; border-top: 1px solid var(--color-primary-alpha-800); }
.panel .empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
  margin: auto;
  padding: 20px;
  svg { width: 48px; height: 48px; color: var(--color-primary); stroke-width: 2.5; }
  p { font-size: 14px; }
  button {
    min-height: 32px;
    padding: 0 18px;
    margin-top: 5px;
    background: var(--color-primary-alpha-800);
    color: color-mix(in srgb, var(--color-primary-font) 30%, var(--color-font));
    &:hover:not(:disabled) { background: var(--color-primary-alpha-700); }
  }
}
.question { text-align: center; padding: 6px 0; }
.choices {
  display: flex;
  justify-content: center;
  gap: 14px;
  button { min-width: 86px; color: var(--color-font); }
  .danger {
    color: white;
    background: @red-700;
    &:hover { background: @red-800; }
    &:active { background: @red-900; }
  }
}
.tip {
  position: absolute;
  z-index: 1;
  box-sizing: border-box;
  max-height: 40%;
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-line;
  padding: 4px 6px;
  font-size: 12px;
  line-height: 1.4;
  border-radius: 4px;
  background: var(--color-content-background);
  box-shadow: 0 1px 8px rgba(0, 0, 0, .22);
}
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
  button + .dislike {
    position: relative;
    margin-top: 6px;
    &::before {
      content: '';
      position: absolute;
      left: 6px;
      right: 6px;
      top: -3px;
      border-top: 1px solid var(--color-primary-alpha-800);
    }
  }
}
@media (prefers-reduced-motion: reduce) {
  .panel { transition: none; }
}
</style>

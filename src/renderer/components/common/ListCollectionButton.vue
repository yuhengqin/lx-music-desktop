<template>
  <div ref="root" :class="$style.collection">
    <base-btn
      ref="main" :class="[$style.action, { [$style.collected]: list }]"
      :disabled="!list && (disabled || collecting)" :aria-busy="collecting || busy || undefined"
      :aria-disabled="busy || undefined" :aria-haspopup="list ? 'dialog' : undefined"
      :aria-description="list ? $t('lists__uncollect_action') : undefined"
      @click="list ? manage('uncollect') : $emit('collect')"
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" :class="{ [$style.spin]: collecting }">
        <use :xlink:href="collecting ? '#icon-refresh' : list ? '#icon-collected' : '#icon-collect'" />
      </svg>
      {{ $t(collecting ? 'list__collecting' : list ? 'list__collected' : 'list__collect') }}
    </base-btn>
    <base-btn
      v-if="list" ref="trigger" :class="$style.trigger"
      :aria-label="$t('lists__collection_menu')" aria-haspopup="menu" :aria-expanded="open"
      :aria-disabled="busy || undefined" :aria-busy="busy || undefined"
      @click="open ? close() : show()" @keydown.down.prevent.stop="show()" @keydown.up.prevent.stop="show(true)"
    >
      <svg viewBox="0 0 451.847 451.847" aria-hidden="true"><use xlink:href="#icon-down" /></svg>
    </base-btn>
    <div
      v-if="open" ref="menu" :class="$style.menu" role="menu" :aria-label="$t('lists__collection_menu')"
      @keydown.esc.prevent.stop="close" @keydown.tab="close"
      @keydown.up.prevent.stop="move(-1)" @keydown.down.prevent.stop="move(1)"
      @keydown.home.prevent.stop="focusItem(0)" @keydown.end.prevent.stop="focusItem(-1)"
    >
      <button type="button" role="menuitem" tabindex="-1" aria-haspopup="dialog" @click="manage('update')">{{ $t('lists__sync_action') }}</button>
      <button type="button" role="menuitem" tabindex="-1" aria-haspopup="dialog" @click="manage('uncollect')">{{ $t('lists__uncollect_action') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from '@common/utils/vueTools'
import { findCollectedSourceList, isCollectingSourceList } from '@renderer/store/list/collectSourceList'
import { fetchingListStatus } from '@renderer/store/list/state'
import { promptSyncSourceList, promptUncollectSourceList } from '@renderer/store/list/syncSourceList'

const props = defineProps<{
  target: { source: LX.OnlineSource, sourceListId: string }
  disabled?: boolean
}>()
defineEmits<{ collect: [] }>()

const collecting = computed(() => isCollectingSourceList(props.target.source, props.target.sourceListId))
const list = computed(() => collecting.value ? undefined : findCollectedSourceList(props.target.source, props.target.sourceListId))
const busy = computed(() => !!list.value && !!fetchingListStatus[list.value.id])
const root = ref<HTMLElement>()
const main = ref<{ $el: HTMLButtonElement }>()
const trigger = ref<{ $el: HTMLButtonElement }>()
const menu = ref<HTMLElement>()
const open = ref(false)

const focusItem = (index: number) => {
  const items = menu.value?.querySelectorAll('button')
  if (items?.length) items[(index + items.length) % items.length].focus()
}
const move = (step: number) => {
  if (menu.value) focusItem(Array.from(menu.value.children).indexOf(document.activeElement!) + step)
}
const show = (last = false) => {
  if (busy.value || !list.value) return
  open.value = true
  void nextTick(() => { focusItem(last ? -1 : 0) })
}
const close = () => {
  open.value = false
  trigger.value?.$el.focus()
}
const manage = (action: 'update' | 'uncollect') => {
  if (!list.value || busy.value) return
  open.value = false
  if (action === 'update') {
    trigger.value?.$el.focus()
    void promptSyncSourceList(list.value)
  } else {
    main.value?.$el.focus()
    void promptUncollectSourceList(list.value)
  }
}

watch([list, busy], () => { open.value = false })
watch(open, (visible, _, cleanup) => {
  if (!visible) return
  const dismiss = (event: Event) => {
    if (!root.value?.contains(event.target as Node)) open.value = false
  }
  document.addEventListener('pointerdown', dismiss, true)
  document.addEventListener('focusin', dismiss, true)
  cleanup(() => {
    document.removeEventListener('pointerdown', dismiss, true)
    document.removeEventListener('focusin', dismiss, true)
  })
})
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.collection {
  position: relative;
  display: flex;
  .action, .trigger {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 32px;
    padding-inline: 12px;
    gap: 6px;
    font-size: 14px;
    white-space: nowrap;
    &[aria-busy=true] { opacity: 1; cursor: progress; }
  }
  .action svg { width: 17px; height: 17px; }
  .collected { border-radius: @form-radius 0 0 @form-radius; }
  .trigger {
    width: 32px;
    padding: 0;
    border-radius: 0 @form-radius @form-radius 0;
    position: relative;
    &::before {
      content: '';
      position: absolute;
      left: 0;
      height: 16px;
      width: 1px;
      background-color: currentColor;
      opacity: .2;
    }
    svg { width: 10px; height: 10px; }
    &[aria-expanded=true] {
      background-color: var(--color-button-background-hover);
      svg { transform: rotate(180deg); }
    }
  }
}
.menu {
  position: absolute;
  z-index: 10;
  top: calc(100% + 6px);
  right: 0;
  min-width: 100%;
  width: max-content;
  box-sizing: border-box;
  padding: 4px;
  background: var(--color-content-background);
  border-radius: @radius-border;
  box-shadow: 0 2px 10px rgba(0, 0, 0, .16);
  button {
    display: block;
    width: 100%;
    text-align: left;
    padding: 0 12px;
    line-height: 34px;
    font-size: @font-body;
    color: var(--color-font);
    background: transparent;
    border: 0;
    border-radius: @form-radius;
    cursor: pointer;
    &:hover, &:focus-visible { background: var(--color-primary-background-hover); }
    &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
    &:active { background: var(--color-primary-background-active); }
  }
}
@media (prefers-reduced-motion: no-preference) {
  .spin { animation: spin 1s linear infinite; }
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>

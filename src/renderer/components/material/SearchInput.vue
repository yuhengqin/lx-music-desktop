<template>
  <div ref="root" :class="$style.container" @focusout="handleFocusOut" @keydown="handleRootKey">
    <div ref="anchor" :class="[$style.search, { [$style.current]: active, [$style.focused]: focused }]">
      <div :class="$style.form">
        <input
          ref="input" :value="modelValue" :placeholder="placeholder" :aria-label="$t('search')"
          role="combobox" aria-autocomplete="list" :aria-expanded="expanded ? 'true' : 'false'"
          :aria-controls="expanded ? 'search-options' : undefined"
          :aria-activedescendant="expanded && selected >= 0 ? 'search-option-' + selected : undefined"
          @input="handleInput" @focus="handleFocus" @click="$emit('open')" @keydown="handleKey"
          @keyup="handleKeyUp" @contextmenu.prevent="paste" @compositionstart="handleCompositionStart"
          @compositionend="handleCompositionEnd"
        >
        <button
          v-if="modelValue" type="button" :class="$style.action" :aria-label="$t('search__clear')" :title="$t('search__clear')"
          @mousedown.prevent @click="clear"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-window-close" /></svg>
        </button>
        <button type="button" :class="$style.action" :aria-label="$t('search')" :title="$t('search')" @mousedown.prevent @click="submitVisible">
          <svg viewBox="0 0 30.239 30.239" aria-hidden="true"><use xlink:href="#icon-search" /></svg>
        </button>
      </div>
      <div v-if="expanded" ref="popup" :class="$style.popup" :style="popupStyle" @mousedown.prevent>
        <div
          id="search-options" ref="options" class="scroll" :class="$style.options" role="listbox" tabindex="-1"
          :aria-label="$t('search')" @mouseleave="selected = -1"
        >
          <div
            v-for="group in indexedGroups" :key="group.key" role="group" :aria-labelledby="group.label ? group.id : undefined"
            :aria-label="group.label ? undefined : $t('search__suggestions')"
          >
            <div v-if="group.label" :id="group.id" :class="$style.groupLabel">{{ group.label }}</div>
            <div
              v-for="entry in group.items" :id="'search-option-' + entry.index" :key="group.key + '-' + entry.index"
              role="option" :aria-selected="selected === entry.index"
              :class="[$style.item, { [$style.selected]: selected === entry.index, [$style.previous]: entry.item.kind === 'previous' }]"
              :title="entry.item.text" @mousemove="selected = entry.index" @click="$emit('select', entry.item)"
              @contextmenu.prevent="$emit('remove', entry.item)"
            >
              <span :class="$style.itemText">{{ entry.item.text }}</span>
              <small v-if="entry.item.kind === 'previous' && entry.item.meta" :class="$style.itemMeta">{{ entry.item.meta }}</small>
            </div>
          </div>
        </div>
        <button v-if="clearHistoryVisible" type="button" :class="$style.clearHistory" @click="$emit('clear-history')">
          {{ $t('history_clear') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from '@common/utils/vueTools'
import { clipboardReadText } from '@common/utils/electron'
import { HOTKEY_COMMON } from '@common/hotKey'
import { appSetting } from '@renderer/store/setting'

const props = defineProps({
  placeholder: { type: String, required: true },
  groups: { type: Array, required: true },
  modelValue: { type: String, required: true },
  active: Boolean,
  open: Boolean,
  clearHistoryVisible: Boolean,
})
const emit = defineEmits([
  'update:modelValue', 'focus', 'blur', 'open', 'submit', 'select', 'remove', 'clear', 'dismiss', 'clear-history',
])

const root = ref(null)
const anchor = ref(null)
const input = ref(null)
const options = ref(null)
const popup = ref(null)
const selected = ref(-1)
const focused = ref(false)
const composing = ref(false)
const popupStyle = reactive({ width: '0px', left: '0px', maxHeight: '0px' })

const indexedGroups = computed(() => {
  let index = 0
  return props.groups.map(group => ({
    key: group.key,
    label: group.label,
    id: 'search-group-' + group.key,
    items: group.items.map(item => ({ item, index: index++ })),
  }))
})
const optionCount = computed(() => indexedGroups.value.reduce((count, group) => count + group.items.length, 0))
const expanded = computed(() => !!props.open && optionCount.value > 0)

watch(() => props.groups, () => {
  selected.value = -1
  if (options.value) options.value.scrollTop = 0
  void nextTick(updatePosition)
})
watch(expanded, visible => {
  if (!visible) selected.value = -1
  void nextTick(updatePosition)
})
watch(selected, index => {
  if (index < 0) return
  void nextTick(() => {
    const container = options.value
    if (!container) return
    const el = container.querySelector('#search-option-' + index)
    if (!el) return
    const top = el.offsetTop
    const bottom = top + el.offsetHeight
    if (top < container.scrollTop) container.scrollTop = top
    else if (bottom > container.scrollTop + container.clientHeight) container.scrollTop = bottom - container.clientHeight
  })
})

const updatePosition = () => {
  if (!expanded.value || !anchor.value) return
  const rect = anchor.value.getBoundingClientRect()
  const margin = 8
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const preferred = Math.max(Math.round(rect.width), 300)
  let width = Math.min(preferred, viewportWidth - margin * 2)
  let left = Math.round(rect.left)
  if (left + width > viewportWidth - margin) left = viewportWidth - margin - width
  if (left < margin) left = margin
  if (left + width > viewportWidth - margin) width = Math.max(0, viewportWidth - margin - left)
  const top = rect.bottom + 4
  popupStyle.width = width + 'px'
  popupStyle.left = Math.max(0, left - Math.round(rect.left)) + 'px'
  popupStyle.maxHeight = Math.max(0, Math.min(viewportHeight * 0.5, viewportHeight - top - margin)) + 'px'
}

const handleWindowResize = () => { updatePosition() }

const focusInput = () => {
  if (!input.value) return
  input.value.focus()
  emit('open')
}
const selectText = () => { input.value?.select() }

onMounted(() => {
  if (appSetting['search.isFocusSearchBox']) focusInput()
  window.key_event.on(HOTKEY_COMMON.focusSearchInput.action, focusInput)
  window.addEventListener('resize', handleWindowResize)
})
onBeforeUnmount(() => {
  window.key_event.off(HOTKEY_COMMON.focusSearchInput.action, focusInput)
  window.removeEventListener('resize', handleWindowResize)
})

const handleInput = event => {
  if (event.isComposing || composing.value) return
  emit('update:modelValue', event.target.value)
}
const handleCompositionStart = () => { composing.value = true }
const handleCompositionEnd = event => {
  composing.value = false
  emit('update:modelValue', event.target.value)
}
const handleFocus = () => {
  focused.value = true
  emit('focus')
}
const handleFocusOut = event => {
  const next = event.relatedTarget
  if (next && root.value?.contains(next)) return
  focused.value = false
  emit('blur')
}

const visibleText = () => input.value?.value ?? props.modelValue

const handleKey = event => {
  if (event.isComposing || event.keyCode == 229) {
    // 组词中的按键交给输入法；标记已处理，避免全局 Escape 清空输入框或退出全屏。
    event.lx_handled = true
    if (event.key == 'Escape') event.stopPropagation()
    return
  }
  const count = expanded.value ? optionCount.value : 0
  if (event.key == 'Enter') {
    event.preventDefault()
    if (count && selected.value >= 0) {
      const flat = indexedGroups.value.flatMap(group => group.items)
      const target = flat[selected.value]
      if (target) emit('select', target.item)
    } else {
      emit('submit', visibleText())
    }
  } else if (event.key == 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    event.lx_handled = true
    selected.value = -1
    emit('dismiss')
  } else if (count && (event.key == 'ArrowDown' || event.key == 'ArrowUp')) {
    event.preventDefault()
    if (event.key == 'ArrowDown') selected.value = selected.value + 1 < count ? selected.value + 1 : 0
    else selected.value = selected.value < 0 ? count - 1 : selected.value - 1
  } else if (count && event.key == 'Home') {
    event.preventDefault()
    selected.value = 0
  } else if (count && event.key == 'End') {
    event.preventDefault()
    selected.value = count - 1
  }
}
const handleKeyUp = event => {
  if (event.key == 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    event.lx_handled = true
  }
}
const handleRootKey = event => {
  if (event.key != 'Escape' || event.isComposing) return
  if (event.target === input.value) return
  event.preventDefault()
  event.stopPropagation()
  event.lx_handled = true
  selected.value = -1
  // 焦点在按钮/滚动区时按 Esc 也要收起浮层并回到输入框（聚焦不能再重新展开）。
  input.value?.focus()
  emit('dismiss')
}

const paste = () => {
  const value = clipboardReadText().trim().replace(/\s+/g, ' ')
  const target = input.value
  if (!target) return
  target.setRangeText(value, target.selectionStart, target.selectionEnd, 'end')
  emit('update:modelValue', target.value)
  target.focus()
}
const clear = () => {
  selected.value = -1
  emit('clear')
  void nextTick(() => { input.value?.focus() })
}
const submitVisible = () => { emit('submit', visibleText()) }

defineExpose({ focusInput, selectText })
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  position: relative;
  flex: 0 1 auto;
  width: clamp(168px, 21vw, 294px);
  min-width: 0;
  height: 30px;
  -webkit-app-region: no-drag;
}

.search {
  position: relative;
  width: 100%;
  border-radius: 8px;
  transition: background-color @transition-normal, box-shadow @transition-normal;
  background-color: var(--color-primary-light-300-alpha-700);

  &.current {
    box-shadow: inset 0 0 0 1px var(--color-primary);
  }
  &:focus-within {
    background-color: var(--color-primary-light-600-alpha-100);
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
    button:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: -2px;
    }
  }

  .form {
    display: flex;
    height: 30px;
    position: relative;
    input {
      flex: auto;
      min-width: 0;
      border: none;
      outline: none;
      background-color: transparent;
      border-radius: 8px 0 0 8px;
      padding: 0 5px 0 10px;
      overflow: hidden;
      font-size: 13.5px;
      line-height: 30px;
      &::placeholder {
        color: color-mix(in srgb, var(--color-font) 80%, var(--color-content-background));
        font-size: .98em;
      }
    }
    .action {
      flex: none;
      display: flex;
      align-items: center;
      justify-content: center;
      border: none;
      outline: none;
      background-color: transparent;
      cursor: pointer;
      height: 100%;
      padding: 0 7px;
      color: var(--color-button-font);
      transition: background-color .2s ease;
      &:last-child {
        border-top-right-radius: 8px;
        border-bottom-right-radius: 8px;
      }
      svg {
        width: 16px;
        height: 16px;
      }
      &:hover {
        background-color: var(--color-primary-alpha-900);
      }
      &:active {
        background-color: var(--color-primary-alpha-800);
      }
    }
  }
}

.popup {
  position: absolute;
  top: calc(100% + 4px);
  z-index: 20;
  display: flex;
  flex-flow: column nowrap;
  box-sizing: border-box;
  font-size: 13px;
  background-color: var(--color-content-background);
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, .2);
  overflow: hidden;
}
.options {
  position: relative;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 4px 0;
  flex: auto;
  outline: none;
}
.groupLabel {
  padding: 8px 12px 4px;
  font-size: 12px;
  color: var(--color-font-label);
  .mixin-ellipsis-1();
}
.item {
  display: flex;
  flex-flow: column nowrap;
  gap: 2px;
  padding: 7px 12px;
  cursor: pointer;
  line-height: 1.35;
  color: var(--color-font);
  &.selected {
    background-color: var(--color-primary-alpha-900);
    color: var(--color-primary);
  }
  &.previous {
    gap: 3px;
  }
}
.itemText {
  min-width: 0;
  .mixin-ellipsis-1();
}
.itemMeta {
  min-width: 0;
  font-size: 11px;
  color: var(--color-font-label);
  .mixin-ellipsis-1();
}
.clearHistory {
  flex: none;
  border: 0;
  border-top: 1px solid var(--color-primary-alpha-900);
  background-color: transparent;
  color: var(--color-font);
  font-size: 12px;
  padding: 10px 12px;
  text-align: right;
  cursor: pointer;
  &:hover {
    background-color: var(--color-primary-alpha-900);
  }
  &:active {
    background-color: var(--color-primary-alpha-800);
  }
  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }
}
</style>

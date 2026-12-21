<template>
  <div ref="root" :class="$style.container" @focusout="handleFocusOut" @keydown="handleRootKey">
    <div ref="anchor" :class="[$style.search, { [$style.current]: active, [$style.focused]: focused }]">
      <div :class="$style.form">
        <input
          ref="input" :value="modelValue" :placeholder="placeholder" :aria-label="$t('search')"
          role="combobox" aria-autocomplete="list" :aria-expanded="expanded ? 'true' : 'false'"
          :aria-controls="expanded ? 'search-listbox' : undefined"
          :aria-activedescendant="popup?.selectedId"
          @input="handleInput" @focus="handleFocus" @click="$emit('open')" @keydown="handleKey"
          @keyup="handleKeyUp" @contextmenu.prevent="paste" @compositionstart="handleCompositionStart"
          @compositionend="handleCompositionEnd"
        >
        <button
          v-if="modelValue" type="button" :class="$style.action" :aria-label="$t('search__clear')"
          @mousedown.prevent @click="clear"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-window-close" /></svg>
        </button>
        <button type="button" :class="$style.action" :aria-label="$t('search')" @mousedown.prevent @click="submitVisible">
          <svg viewBox="0 0 30.239 30.239" aria-hidden="true"><use xlink:href="#icon-search" /></svg>
        </button>
      </div>
      <SearchCandidates
        v-if="expanded" ref="popup" :style="popupStyle" :groups="groups" :clear-history-visible="clearHistoryVisible"
        @mousedown.prevent @select="emit('select', $event)" @remove="emit('remove', $event)"
        @clear-history="emit('clear-history')" @focus-input="input.focus()"
      />
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from '@common/utils/vueTools'
import { clipboardReadText } from '@common/utils/electron'
import { HOTKEY_COMMON } from '@common/hotKey'
import { appSetting } from '@renderer/store/setting'
import SearchCandidates from './SearchCandidates.vue'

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
const popup = ref(null)
const focused = ref(false)
const composing = ref(false)
const popupStyle = reactive({ width: '0px', left: '0px', maxHeight: '0px' })

const expanded = computed(() => props.open && props.groups.length > 0)
watch(expanded, visible => {
  if (visible) updatePosition()
})

const updatePosition = () => {
  if (!expanded.value || !anchor.value) return
  const rect = anchor.value.getBoundingClientRect()
  const margin = 8
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const preferred = Math.max(Math.round(rect.width), 340)
  let width = Math.min(preferred, viewportWidth - margin * 2)
  let left = Math.round(rect.left)
  if (left + width > viewportWidth - margin) left = viewportWidth - margin - width
  if (left < margin) left = margin
  if (left + width > viewportWidth - margin) width = Math.max(0, viewportWidth - margin - left)
  const top = rect.bottom + 6
  popupStyle.width = width + 'px'
  popupStyle.left = (left - Math.round(rect.left)) + 'px'
  popupStyle.maxHeight = Math.max(0, Math.min(viewportHeight * 0.68, viewportHeight - top - margin)) + 'px'
}

const handleWindowResize = () => { updatePosition() }

const focusInput = () => {
  if (!input.value) return
  input.value.focus()
  emit('open')
}
const selectText = () => { input.value?.select() }

onMounted(() => {
  // App 挂载后才显示根节点，隐藏期间无法聚焦。首次启动先处理许可协议。
  if (appSetting['search.isFocusSearchBox'] && appSetting['common.isAgreePact']) void nextTick(focusInput)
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
  if (popup.value?.handleKey(event)) {
    event.preventDefault()
  } else if (event.key == 'Enter') {
    event.preventDefault()
    emit('submit', visibleText())
  } else if (event.key == 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    event.lx_handled = true
    emit('dismiss')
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
  popup.value?.resetSelection()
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
</style>

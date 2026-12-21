<template>
  <div :class="$style.container">
    <div :class="[$style.search, {[$style.current]: active}]">
      <div :class="$style.form">
        <input
          ref="input" v-model="text" :placeholder="placeholder" :aria-label="$t('search')"
          role="combobox" aria-autocomplete="list" :aria-expanded="!!list.length"
          :aria-controls="list.length ? 'search-options' : undefined"
          :aria-activedescendant="selected >= 0 ? 'search-option-' + selected : undefined"
          @focus="$emit('focus', input)" @click="$emit('open')" @blur="$emit('blur')" @keydown="handleKey"
          @contextmenu.prevent="paste"
        >
        <transition enter-active-class="animated zoomIn" leave-active-class="animated zoomOut">
          <button v-show="text" type="button" :aria-label="$t('search__clear')" @mousedown.prevent @click="clear">
            <svg height="100%" viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-window-close" /></svg>
          </button>
        </transition>
        <button type="button" :aria-label="$t('search')" @mousedown.prevent @click="search">
          <svg height="100%" viewBox="0 0 30.239 30.239" aria-hidden="true"><use xlink:href="#icon-search" /></svg>
        </button>
      </div>
      <ul
        v-if="list.length" id="search-options" ref="options" class="scroll" :class="$style.list" role="listbox"
        :aria-label="$t('search')" @mousedown.prevent @mouseleave="selected = -1"
      >
        <li
          v-for="(item, index) in list" :id="'search-option-' + index" :key="index"
          role="option" :aria-selected="selected == index" :class="{[$style.select]: selected == index}"
          :title="item.kind == 'history' ? $t('history_remove') : item.text"
          @mousemove="selected = index" @click="$emit('select', item)" @contextmenu.prevent="$emit('remove', item)"
        >
          <small v-if="item.label">{{ item.label }}</small>
          <span>{{ item.text }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from '@common/utils/vueTools'
import { clipboardReadText } from '@common/utils/electron'
import { HOTKEY_COMMON } from '@common/hotKey'
import { appSetting } from '@renderer/store/setting'

const props = defineProps({
  placeholder: { type: String, required: true },
  list: { type: Array, required: true },
  modelValue: { type: String, required: true },
  active: Boolean,
})
const emit = defineEmits(['update:modelValue', 'focus', 'open', 'blur', 'dismiss', 'select', 'submit', 'remove'])
const input = ref(null)
const options = ref(null)
const selected = ref(-1)
const text = computed({
  get: () => props.modelValue,
  set: value => { emit('update:modelValue', value) },
})
watch(() => props.list, () => {
  selected.value = -1
  if (options.value) options.value.scrollTop = 0
})

const focusInput = () => input.value.focus()
const search = () => {
  if (!props.active && !text.value.trim()) {
    focusInput()
    emit('open')
    return
  }
  emit('submit')
}
onMounted(() => {
  if (appSetting['search.isFocusSearchBox']) focusInput()
  window.key_event.on(HOTKEY_COMMON.focusSearchInput.action, focusInput)
})
onBeforeUnmount(() => {
  window.key_event.off(HOTKEY_COMMON.focusSearchInput.action, focusInput)
})

const handleKey = event => {
  if (event.isComposing) return
  const count = props.list.length
  if (event.key == 'Enter') {
    event.preventDefault()
    if (selected.value < 0) emit('submit')
    else emit('select', props.list[selected.value])
  } else if (event.key == 'Escape') {
    emit('dismiss')
  } else if (count && (event.key == 'ArrowDown' || event.key == 'ArrowUp')) {
    event.preventDefault()
    if (event.key == 'ArrowDown') selected.value = selected.value + 1 < count ? selected.value + 1 : 0
    else selected.value = selected.value < 0 ? count - 1 : selected.value - 1
    options.value.children[selected.value]?.scrollIntoView({ block: 'nearest' })
  }
}

const paste = () => {
  const value = clipboardReadText().trim().replace(/\s+/g, ' ')
  input.value.setRangeText(value, input.value.selectionStart, input.value.selectionEnd, 'end')
  text.value = input.value.value
  focusInput()
}
const clear = () => {
  focusInput()
  text.value = ''
  emit('submit')
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  position: relative;
  width: 35%;
  height: @height-toolbar * 0.52;
  -webkit-app-region: no-drag;
}

.search {
  position: absolute;
  width: 100%;
  border-radius: @form-radius;
  transition: box-shadow .4s ease, background-color @transition-normal;
  display: flex;
  flex-flow: column nowrap;
  background-color: var(--color-primary-light-300-alpha-700);

  &.current {
    box-shadow: inset 0 0 0 1px var(--color-primary);
  }
  &:focus-within {
    background-color: var(--color-primary-light-600-alpha-100);
    box-shadow: 0 1px 5px 0 rgba(0,0,0,.2);
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
    button:focus-visible {
      outline: 2px solid var(--color-primary);
      outline-offset: -2px;
    }
  }
  .form {
    display: flex;
    height: @height-toolbar * 0.52;
    position: relative;
    input {
      flex: auto;
      // border: 1px solid;
      border-top-left-radius: 3px;
      border-bottom-left-radius: 3px;
      background-color: transparent;
      // border-bottom: 2px solid var(--color-primary);
      // border-color: var(--color-primary);
      border: none;
      min-width: 0;

      outline: none;
      // height: @height-toolbar * .7;
      padding: 0 5px;
      overflow: hidden;
      font-size: 13.5px;
      line-height: @height-toolbar * 0.52 + 5px;
      &::placeholder {
        color: color-mix(in srgb, var(--color-font) 80%, var(--color-content-background));
        font-size: .98em;
      }
    }
    button {
      flex: none;
      border: none;
      // background-color: @color-search-form-background;
      background-color: transparent;
      outline: none;
      cursor: pointer;
      height: 100%;
      padding: 6px 7px;
      color: var(--color-button-font);
      transition: background-color .2s ease;

      &:last-child {
        border-top-right-radius: 3px;
        border-bottom-right-radius: 3px;
      }

      &:hover {
        background-color: var(--color-button-background-hover);
      }
      &:active {
        background-color: var(--color-button-background-active);
      }
    }
  }
  .list {
    font-size: 13px;
    max-height: 50vh;
    overflow-y: auto;
    overscroll-behavior: contain;
    background-color: var(--color-content-background);
    border-radius: 0 0 @form-radius @form-radius;
    li {
      display: flex;
      align-items: center;
      gap: 10px;
      cursor: pointer;
      padding: 8px;
      line-height: 1.3;
      span {
        .mixin-ellipsis-1();
      }
      small {
        flex: none;
        color: color-mix(in srgb, var(--color-font) 80%, var(--color-content-background));
        font-size: 11px;
      }
      &.select {
        background-color: var(--color-button-background-hover);
      }
    }
  }
}

</style>

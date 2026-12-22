<template>
  <teleport to="#root">
    <ul ref="dom_menu" :class="[$style.list, { [$style.keyboard]: keyboard }]" :style="menuStyles" role="toolbar" :aria-hidden="!modelValue" :inert="modelValue ? undefined : ''" @keydown="navigate">
      <li
        v-for="item in menus"
        v-show="!item.hide && (item.action == 'download' ? appSetting['download.enable'] : true)"
        :key="item.action"
        :class="[$style.listItem, { [$style.divider]: item.divider }]"
        :role="keyboard ? 'button' : 'tab'"
        :aria-disabled="keyboard && item.disabled ? true : undefined"
        tabindex="0"
        :aria-label="item[itemName]"
        :disabled="item.disabled ? true : null"
        @click="menuClick(item)"
      >
        {{ item[itemName] }}
      </li>
    </ul>
  </teleport>
</template>

<script>
import { computed, watch } from '@common/utils/vueTools'
import useMenuLocation from '@renderer/utils/compositions/useMenuLocation'

import { appSetting } from '@renderer/store/setting'


export default {
  name: 'MenuToolBar',
  props: {
    keyboard: Boolean,
    modelValue: {
      type: Boolean,
      required: true,
    },
    xy: {
      type: Object,
      required: true,
    },
    menus: {
      type: Array,
      default() {
        return []
      },
    },
    itemName: {
      type: String,
      default: 'name',
    },
  },
  emits: ['update:modelValue', 'menu-click'],
  setup(props, { emit }) {
    const visible = computed(() => props.modelValue)
    const location = computed(() => props.xy)

    const onHide = () => {
      emit('update:modelValue', false)
      menuClick(null)
    }

    const { dom_menu, menuStyles } = useMenuLocation({
      visible,
      location,
      onHide,
    })

    let trigger
    const controls = () => [...dom_menu.value.children].filter(el => !el.hasAttribute('disabled') && el.offsetHeight)
    watch(visible, show => {
      if (!props.keyboard) return
      if (show) {
        trigger = document.activeElement
        controls()[0]?.focus()
      } else if (dom_menu.value.contains(document.activeElement) || document.activeElement === document.body) {
        trigger?.focus()
      }
    }, { flush: 'post' })
    const navigate = event => {
      if (!props.keyboard) return
      event.stopPropagation()
      const items = controls()
      const index = items.indexOf(event.target)
      switch (event.key) {
        case 'Escape':
        case 'Tab':
          onHide()
          break
        case 'Enter':
        case ' ':
          if (!event.repeat) event.target.click()
          break
        case 'ArrowDown':
        case 'ArrowUp':
          items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus()
          break
        default:
          return
      }
      event.preventDefault()
    }

    const menuClick = (item) => {
      if (item?.disabled) return
      emit('menu-click', item)
    }

    return {
      dom_menu,
      menuStyles,
      menuClick,
      navigate,
      appSetting,
    }
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.list {
  font-size: @font-body;
  position: absolute;
  opacity: 0;
  transform: scale(0);
  transform-origin: 0 0 0;
  transition: .14s ease;
  transition-property: transform, opacity;
  border-radius: @radius-border;
  background-color: var(--color-content-background);
  box-shadow: 0 1px 8px 0 rgba(0,0,0,.2);
  z-index: 10;
  max-height: calc(100% - 12px);
  overflow-y: auto;
  // will-change: transform;
}
.keyboard .listItem {
  text-align: left;
  padding: 0 16px;
  &.divider { border-top: 1px solid var(--color-primary-alpha-700); }
}
.keyboard .listItem:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
  background-color: var(--color-primary-background-hover);
}
.listItem {
  cursor: pointer;
  min-width: 96px;
  line-height: 34px;
  // color: var(--color-button-font);
  padding: 0 10px;
  text-align: center;
  outline: none;
  transition: @transition-normal;
  transition-property: background-color, opacity;
  box-sizing: border-box;
  .mixin-ellipsis-1();
  // background-color: var(--color-primary-light-600-alpha-800);

  &:hover {
    background-color: var(--color-primary-background-hover);
  }
  &:active {
    background-color: var(--color-primary-background-active);
  }

  &[disabled] {
    cursor: default;
    opacity: .4;
    &:hover {
      background: none !important;
    }
  }
}

</style>

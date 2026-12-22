<template>
  <ul :class="[$style.list, $style[align]]" role="tablist" aria-orientation="horizontal" @keydown="handleKeydown">
    <li
      v-for="(item, index) in list"
      :key="item[itemKey]" :class="[$style.listItem, {[$style.active]: modelValue == item[itemKey]}]"
      :tabindex="isTabbable(item, index) ? 0 : -1" role="tab"
      :aria-label="item[itemLabel]" :aria-selected="modelValue == item[itemKey]" @click="handleToggle(item[itemKey])"
    >
      <span :class="$style.label">{{ item[itemLabel] }}</span>
    </li>
  </ul>
</template>

<script>
import { computed } from '@common/utils/vueTools'

export default {
  props: {
    list: {
      type: Array,
      default() {
        return []
      },
    },
    align: {
      type: String,
      default: 'left',
    },
    itemKey: {
      type: String,
      default: 'id',
    },
    itemLabel: {
      type: String,
      default: 'label',
    },
    modelValue: {
      type: [String, Number],
      default: '',
    },
  },
  emits: ['update:modelValue', 'change'],
  setup(props, { emit }) {
    const hasSelected = computed(() => props.list.some(item => item[props.itemKey] == props.modelValue))
    const isTabbable = (item, index) => hasSelected.value
      ? item[props.itemKey] == props.modelValue
      : index === 0

    const handleToggle = id => {
      if (id == props.modelValue) return
      emit('update:modelValue', id)
      emit('change', id)
    }

    const handleKeydown = event => {
      const target = event.target?.closest?.('[role=tab]')
      if (!target || !event.currentTarget?.contains(target)) return
      if (event.key == 'Enter' || event.key == ' ') {
        event.preventDefault()
        target.click()
        return
      }
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      const tabs = [...event.currentTarget.querySelectorAll('[role=tab]')]
      let index = tabs.indexOf(target)
      if (index < 0) return
      event.preventDefault()
      if (event.key == 'ArrowRight') index = (index + 1) % tabs.length
      else if (event.key == 'ArrowLeft') index = (index - 1 + tabs.length) % tabs.length
      else if (event.key == 'Home') index = 0
      else index = tabs.length - 1
      tabs[index]?.focus()
    }

    return {
      isTabbable,
      handleToggle,
      handleKeydown,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.list {
  display: flex;
  flex-flow: row nowrap;
  font-size: @font-emphasis;
  font-weight: 500;
  gap: 24px;
  padding: 0 var(--page-inset);

  &.left {
    justify-content: flex-start;
  }
  &.center {
    justify-content: center;
  }
  &.right {
    justify-content: flex-end;
  }
}
.listItem {
  display: block;
  // padding: 5px 15px;
  cursor: pointer;
  transition: color @transition-normal;
  border-radius: 3px;

  &:hover {
    color: var(--color-accent-text);
  }

  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  &.active {
    color: var(--color-accent-text);
    cursor: default;

    >.label {
      &:after {
        // background-color: var(--color-primary);
        opacity: 1;
        transform: translateY(0);
      }
    }
  }
}

.label {
  position: relative;
  display: flex;
  align-items: center;
  min-height: var(--tab-height);
  line-height: 22px;
  &:after {
    .mixin-after();
    left: 0;
    bottom: 0;
    width: 100%;
    height: 2px;
    border-radius: 20px;
    background-color: transparent;
    transform: translateY(-4px);
    opacity: 0;
    background-color: var(--color-primary);
    transition: @transition-fast;
    transition-property: transform, opacity;
  }
}
</style>

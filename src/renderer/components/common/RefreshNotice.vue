<template>
  <div v-if="notice" :class="[$style.notice, $style[notice.kind || 'info']]" role="status">
    <span :class="$style.text" :title="notice.text">{{ notice.text }}</span>
    <button v-if="notice.retry" type="button" :class="$style.retry" @click="$emit('retry')">{{ $t('retry') }}</button>
  </div>
</template>

<script setup>
defineProps({
  notice: {
    type: Object,
    default: null,
  },
})
defineEmits(['retry'])
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.notice {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  padding: 5px 9px;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--color-font);
  background-color: var(--color-primary-alpha-900);
}
.text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.retry {
  flex: none;
  padding: 2px 4px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--color-font);
  font-size: 12px;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
  &:hover {
    background-color: var(--color-primary-alpha-800);
  }
  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
}
</style>

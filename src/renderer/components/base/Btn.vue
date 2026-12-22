<template>
  <button
    :class="[$style.btn, {[$style.primary]: primary}, {[$style.min]: min}, {[$style.outline]: outline}]"
    tabindex="0"
    :disabled="disabled"
  >
    <slot />
  </button>
</template>

<script>
export default {
  props: {
    primary: Boolean,
    min: {
      type: Boolean,
    },
    outline: {
      type: Boolean,
      default: false,
    },
    disabled: {
      type: Boolean,
      default: false,
    },
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.btn {
  display: inline-block;
  border: none;
  border-radius: @form-radius;
  cursor: pointer;
  padding: 6px 16px;
  line-height: 20px;
  font-weight: 500;
  &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
  color: var(--color-accent-text);
  outline: none;
  transition: background-color 0.2s ease;
  background-color: var(--color-button-background);
  font-size: @font-body;
  &[disabled] {
    opacity: .4;
    cursor: default;
  }

  &.primary {
    color: var(--color-content-background);
    background-color: var(--color-accent-text);
    &:hover:not(:disabled) { background-color: color-mix(in srgb, var(--color-accent-text) 85%, var(--color-font)); }
    &:active:not(:disabled) { background-color: color-mix(in srgb, var(--color-accent-text) 70%, var(--color-font)); }
    &:focus-visible { outline-offset: 2px; }
  }

  &.outline {
    background-color: transparent;
  }

  &:hover:not(:disabled) {
    background-color: var(--color-button-background-hover);
  }
  &:active:not(:disabled) {
    background-color: var(--color-button-background-active);
  }
}

.min {
  padding: 3px 8px;
  line-height: 18px;
  font-size: 12px;
}

</style>

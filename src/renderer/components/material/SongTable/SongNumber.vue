<template>
  <div class="num no-select" :class="$style.number" @click.stop @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keyup.enter.stop>
    <button v-if="playable" type="button" :aria-label="$t('list__play')" :aria-description="name" @click="$emit('play')">
      <span>{{ index + 1 }}</span>
      <svg aria-hidden="true" viewBox="0 0 1024 1024"><use xlink:href="#icon-play" /></svg>
    </button>
    <span v-else>{{ index + 1 }}</span>
    <svg :class="$style.current" aria-hidden="true" viewBox="0 0 16 16" stroke="currentColor" stroke-width="2" stroke-linecap="round">
      <path d="M3 7v6M8 3v10M13 5v8" />
    </svg>
  </div>
</template>

<script setup lang="ts">
defineProps<{ index: number, name: string, playable: boolean }>()
defineEmits<{ play: [] }>()
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.number {
  position: relative;
  display: grid;
  place-items: center;
  color: var(--color-caption);
  font-size: @font-caption;
  font-variant-numeric: tabular-nums;

  button {
    display: grid;
    place-items: center;
    width: 100%;
    height: 28px;
    color: inherit;
    background: transparent;
    border: none;
    padding: 0;
    font: inherit;
    cursor: pointer;
    &:focus-visible { outline: 2px solid var(--color-accent-text); outline-offset: -2px; }
  }
  svg { display: none; width: 14px; height: 14px; color: var(--color-accent-text); }
  .current { position: absolute; pointer-events: none; }
}
[aria-current=true] .number {
  span { visibility: hidden; }
  .current { display: block; }
}
:global(.list-item):is(:hover, :has(:focus-visible)) .number button {
  span { display: none; }
  svg { display: block; }
  ~ .current { display: none; }
}
</style>

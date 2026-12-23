<template>
  <div :class="$style.cover" aria-hidden="true">
    <img v-if="url" :key="url" :src="url" alt="" loading="lazy" decoding="async" @error="onError">
    <svg v-else viewBox="0 0 425.2 425.2"><use xlink:href="#icon-album" /></svg>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from '@common/utils/vueTools'
import { songListCoverUrl } from '@renderer/utils/songListCover'

const props = defineProps<{ src?: string, fallback?: string }>()
const failed = ref<string[]>([])
watch(() => props.src, () => { failed.value = [] })
const url = computed(() => [props.src, props.fallback].map(songListCoverUrl)
  .find(src => src && !failed.value.includes(src)))
const onError = (event: Event) => {
  failed.value.push((event.currentTarget as HTMLImageElement).src)
}
</script>

<style lang="less" module>
.cover {
  flex: none;
  width: var(--playlist-cover);
  aspect-ratio: 1;
  align-self: flex-start;
  display: grid;
  place-items: center;
  border-radius: 6px;
  overflow: hidden;
  background-color: var(--color-primary-alpha-900);
  color: var(--color-font-label);
  opacity: .9;
  box-shadow: 0 0 2px 0 rgba(0,0,0,.2);

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  svg {
    width: 36%;
    height: 36%;
  }
}
</style>

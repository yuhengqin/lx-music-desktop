<template>
  <layout-play-bar detail data-detail-controls>
    <template #actions="{ toolClass }">
      <button
        type="button" :class="toolClass" :aria-label="$t('comment__show')" :aria-pressed="isShowPlayComment"
        @click="setShowPlayComment(!isShowPlayComment)"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-comment" /></svg>
      </button>
      <span v-if="status" :class="$style.status" role="status">{{ status }}</span>
    </template>
    <template #tools="{ toolClass }">
      <MoreTools :tool-class="toolClass" />
    </template>
  </layout-play-bar>
</template>

<script setup>
import { isShowPlayComment, status } from '@renderer/store/player/state'
import { setShowPlayComment } from '@renderer/store/player/action'
import MoreTools from './components/MoreTools.vue'
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.status {
  font-size: @font-secondary;
  color: var(--color-caption);
  line-height: 1.4;
  overflow-wrap: anywhere;
  @media (width >= 1000px) { .mixin-ellipsis-2(); }
  @media (width < 1000px) {
    position: absolute;
    top: 100%;
    inset-inline: 0;
    display: block;
    line-height: 1.2;
    text-align: center;
    .mixin-ellipsis-1();
  }
}
</style>

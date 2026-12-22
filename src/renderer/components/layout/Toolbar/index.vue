<template>
  <div :class="[$style.toolbar, { [$style.fullscreen]: isFullscreen }]">
    <div :class="$style.left">
      <NavButtons />
      <SearchInput />
    </div>
    <NeteaseAccount v-if="appSetting['common.isAgreePact']" />
    <ControlBtns v-if="appSetting['common.controlBtnPosition'] == 'right'" />
  </div>
</template>

<script setup>
import { isFullscreen } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'
import ControlBtns from './ControlBtns.vue'
import NeteaseAccount from './NeteaseAccount.vue'
import SearchInput from './SearchInput.vue'
import NavButtons from './NavButtons.vue'

</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.toolbar {
  display: flex;
  height: var(--toolbar-height);
  align-items: center;
  padding-left: var(--page-inset);
  -webkit-app-region: drag;
  z-index: 2;

  &.fullscreen {
    -webkit-app-region: no-drag;
  }
}

.left {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
}

</style>

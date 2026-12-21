<template>
  <div :class="$style.nav" role="group" :aria-label="$t('navigation')">
    <button
      type="button" :class="$style.btn" :disabled="!navigationState.canGoBack"
      :aria-label="backLabel" :title="navigationState.canGoBack ? undefined : backLabel" @click="handleBack"
    >
      <svg viewBox="0 0 451.847 451.847" aria-hidden="true"><use xlink:href="#icon-left" /></svg>
    </button>
    <button
      type="button" :class="$style.btn" :disabled="!navigationState.canGoForward"
      :aria-label="forwardLabel" :title="navigationState.canGoForward ? undefined : forwardLabel" @click="handleForward"
    >
      <svg viewBox="0 0 451.846 451.847" aria-hidden="true"><use xlink:href="#icon-right" /></svg>
    </button>
    <button
      type="button" :class="$style.btn" :disabled="!refreshEnabled" :aria-busy="refreshBusy ? 'true' : undefined"
      :aria-label="refreshLabel" :title="refreshEnabled ? undefined : refreshLabel" @click="handleRefresh"
    >
      <svg :class="{ [$style.spin]: refreshBusy }" viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-refresh" /></svg>
    </button>
  </div>
</template>

<script setup>
import { computed } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { useI18n } from '@renderer/plugins/i18n'
import { goBack, goForward, navigationState } from '@renderer/utils/navigation'
import { refreshViewState, runRefresh } from '@renderer/utils/refreshView'

const t = useI18n()

const backLabel = computed(() => navigationState.canGoBack ? t('back') : t('nav__back_unavailable'))
const forwardLabel = computed(() => navigationState.canGoForward ? t('forward') : t('nav__forward_unavailable'))

const refreshBusy = computed(() => !!appSetting['common.isAgreePact'] && refreshViewState.value.registered && refreshViewState.value.busy)
const refreshEnabled = computed(() => !!appSetting['common.isAgreePact'] && refreshViewState.value.registered && refreshViewState.value.can && !refreshBusy.value)
const refreshLabel = computed(() => {
  if (refreshBusy.value) return t('nav__refreshing')
  if (refreshEnabled.value) return t('refresh')
  return t('nav__refresh_unavailable')
})

const handleBack = () => { goBack() }
const handleForward = () => { goForward() }
const handleRefresh = () => { void runRefresh() }
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.nav {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  -webkit-app-region: no-drag;
}

.btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--color-font);
  cursor: pointer;
  transition: background-color 0.2s ease, opacity 0.2s ease;

  svg {
    width: 16px;
    height: 16px;
  }

  &:hover:not(:disabled) {
    background-color: var(--color-primary-alpha-900);
  }
  &:active:not(:disabled) {
    background-color: var(--color-primary-alpha-800);
  }
  &:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  &:disabled {
    opacity: .38;
    cursor: default;
  }
}

.spin {
  animation: nav-spin 1s linear infinite;
}

@keyframes nav-spin {
  to { transform: rotate(360deg); }
}
</style>

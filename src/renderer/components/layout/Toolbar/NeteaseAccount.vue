<template>
  <div
    ref="root" :class="$style.account"
    @keydown.space.stop @keyup.space.stop @keydown.enter.stop @keydown.esc="escape"
  >
    <button
      ref="trigger" type="button" :class="$style.trigger"
      :aria-label="signedIn ? $t('heart_account') + ' · ' + account.nickname : label"
      :aria-expanded="hasPanel ? visible : undefined" :aria-controls="visible ? 'netease-account' : undefined"
      :aria-haspopup="hasPanel ? undefined : 'dialog'" :aria-busy="busy" @click="toggle"
    >
      <img
        v-if="account.avatarUrl && !avatarFailed" :class="$style.avatar" :src="account.avatarUrl"
        alt="" referrerpolicy="no-referrer" @error="avatarFailed = true"
      >
      <svg v-else :class="$style.avatar" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <circle cx="12" cy="9" r="3.3" />
        <path d="M5 19a7.5 7.5 0 0 1 14 0" />
      </svg>
      <bdi :class="$style.label">{{ label }}</bdi>
      <svg v-if="hasPanel" :class="$style.arrow" viewBox="0 0 451.847 451.847" aria-hidden="true"><use xlink:href="#icon-down" /></svg>
    </button>
    <section v-if="visible" id="netease-account" :class="$style.panel" class="scroll" :aria-label="$t('heart_account')">
      <h3>{{ $t('heart_account') }}</h3>
      <template v-if="signedIn">
        <bdi :class="$style.nickname">{{ account.nickname }}</bdi>
        <p :class="$style.status">
          <svg v-if="account.ready" viewBox="0 0 24 24" aria-hidden="true"><use xlink:href="#icon-heart-mode" /></svg>
          {{ $t(account.ready ? 'heart_ready' : 'heart_unready') }}
        </p>
        <p v-if="!account.persistent">{{ $t('heart_memory') }}</p>
      </template>
      <p v-if="account.clearPending" role="alert">{{ $t('heart_clearFailed') }}</p>
      <p v-else-if="error" role="status">{{ $t('heart_' + error) }}</p>
      <div :class="$style.actions">
        <base-btn v-if="!signedIn" min :disabled="busy" @click="login">{{ $t('heart_scan') }}</base-btn>
        <base-btn v-if="account.clearPending" min :disabled="busy" @click="signOut">{{ $t('heart_retryClear') }}</base-btn>
        <template v-else>
          <base-btn v-if="!account.ready && (signedIn || error)" min :disabled="busy" @click="refresh">{{ $t('heart_refresh') }}</base-btn>
          <base-btn v-if="signedIn || account.persistent || error === 'storage'" min :disabled="busy" @click="signOut">{{ $t('heart_logout') }}</base-btn>
        </template>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed, ref, watch } from '@common/utils/vueTools'
import { logout } from '@renderer/core/player/heartMode'
import { useI18n } from '@renderer/plugins/i18n'
import { account, accountError, accountBusy, checkAccount, openLogin } from '@renderer/store/heartMode/account'

const t = useI18n()
const root = ref(null)
const trigger = ref(null)
const visible = ref(false)
const avatarFailed = ref(false)
const signingOut = ref(false)
const busy = computed(() => accountBusy.value || signingOut.value)
const signedIn = computed(() => account.value.nickname !== null)
const error = computed(() => accountError.value === 'cancel' ? undefined : accountError.value)
const hasPanel = computed(() => signedIn.value || !!account.value.clearPending || !!error.value)
const label = computed(() => account.value.nickname ?? t(hasPanel.value || busy.value ? 'heart_account' : 'heart_signIn'))

if (!accountBusy.value && !account.value.ready) void checkAccount()

watch(() => account.value.avatarUrl, () => { avatarFailed.value = false })
watch(hasPanel, show => { if (!show) visible.value = false })
watch(visible, (show, _, onCleanup) => {
  if (!show) return
  const dismiss = event => {
    if (!root.value.contains(event.target)) visible.value = false
  }
  document.addEventListener('pointerdown', dismiss, true)
  document.addEventListener('focusin', dismiss, true)
  onCleanup(() => {
    document.removeEventListener('pointerdown', dismiss, true)
    document.removeEventListener('focusin', dismiss, true)
  })
})

const escape = event => {
  if (!visible.value) return
  event.stopPropagation()
  event.preventDefault()
  visible.value = false
  trigger.value.focus()
}
const login = () => {
  visible.value = false
  trigger.value.focus()
  void openLogin()
}
const toggle = () => {
  if (hasPanel.value) {
    trigger.value.focus()
    visible.value = !visible.value
  } else if (!busy.value) login()
}
const refresh = () => {
  trigger.value.focus()
  void checkAccount(true)
}
const signOut = async() => {
  trigger.value.focus()
  signingOut.value = true
  try {
    await logout()
  } finally {
    signingOut.value = false
  }
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.account {
  position: relative;
  margin: 0 12px 0 auto;
  max-width: 40%;
  min-width: 0;
  -webkit-app-region: no-drag;
  button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
}
.trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  height: 34px;
  border: 0;
  border-radius: @radius-border;
  padding: 0 8px;
  cursor: pointer;
  color: var(--color-font);
  font-size: @font-body;
  background: transparent;
  &:hover, &[aria-expanded=true] { background: var(--color-primary-alpha-900); }
  &[aria-expanded=true] .arrow { transform: rotate(180deg); }
  &[aria-busy=true] { cursor: progress; }
}
.avatar {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  object-fit: cover;
  color: var(--color-primary);
}
.label {
  max-width: 150px;
  .mixin-ellipsis-1();
}
.arrow {
  flex: none;
  width: 10px;
  height: 10px;
}
.panel {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  box-sizing: border-box;
  width: 246px;
  max-height: calc(100vh - 80px);
  padding: 14px 16px;
  font-size: 13px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  background: var(--color-content-background);
  border-radius: @radius-border;
  box-shadow: 0 2px 10px rgba(0, 0, 0, .16);
  h3 { font-size: 12px; }
  p { margin-top: 6px; }
}
.nickname {
  display: block;
  margin-top: 2px;
  font-size: 16px;
  font-weight: 600;
}
.status {
  display: flex;
  align-items: center;
  gap: 5px;
  svg { flex: none; width: 16px; height: 16px; color: var(--color-primary); }
}
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--color-primary-alpha-800);
  button { min-height: 28px; color: var(--color-font); }
}
</style>

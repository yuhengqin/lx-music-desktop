<template>
  <HeartDialog :show="loginOpen" :title="$t('heart_loginTitle')" close-btn width="360px" @close="closeLogin()">
    <h3 class="center">{{ $t('heart_loginTitle') }}</h3>
    <div :class="$style.scan">
      <img v-if="qr" :src="qr" :class="$style.code" :alt="$t('heart_scan')">
      <p role="status">
        <template v-if="scan === 'wait'">{{ hint[0] }}<strong>{{ $t('heart_app') }}</strong>{{ hint[1] }}</template>
        <template v-else>{{ $t('heart_' + (scan === 'error' ? accountError : scan)) }}</template>
      </p>
      <base-btn v-if="scan === 'expired' || scan === 'error'" :disabled="accountBusy" @click="retryLogin()">
        {{ $t(account.nickname ? 'heart_refresh' : scan === 'expired' ? 'heart_newCode' : 'heart_retry') }}
      </base-btn>
    </div>
  </HeartDialog>
</template>

<script setup>
import { computed, onBeforeUnmount } from '@common/utils/vueTools'
import { useI18n } from '@renderer/plugins/i18n'
import HeartDialog from './HeartDialog.vue'
import { loginOpen, account, qr, scan, accountError, accountBusy, retryLogin, closeLogin } from '@renderer/store/heartMode/account'

const t = useI18n()
const hint = computed(() => t('heart_wait').split('{app}'))
onBeforeUnmount(() => { closeLogin() })
</script>

<style lang="less" module>
.scan {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: calc(216px + 2.9em);
  font-size: 14px;
  text-align: center;
}
.code { width: 216px; max-width: 100%; aspect-ratio: 1; }
</style>

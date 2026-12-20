<template>
  <HeartDialog :show="loginOpen" :title="$t('heart_account')" width="360px" @close="closeLogin()">
    <h3>{{ $t('heart_account') }}</h3>
    <p>{{ $t('heart_preference') }}</p>
    <img v-if="qr" :src="qr" :class="$style.code" :alt="$t('heart_wait')">
    <p role="status">{{ $t('heart_' + (scan === 'error' ? accountError : scan)) }}</p>
    <div :class="$style.actions">
      <base-btn v-if="['expired', 'error'].includes(scan)" :disabled="accountBusy" @click="retryLogin()">
        {{ $t(account.nickname ? 'heart_refresh' : scan === 'expired' ? 'heart_newCode' : 'heart_retry') }}
      </base-btn>
      <base-btn outline @click="closeLogin()">{{ $t('btn_cancel') }}</base-btn>
    </div>
  </HeartDialog>
</template>

<script setup>
import { onBeforeUnmount } from '@common/utils/vueTools'
import HeartDialog from './HeartDialog.vue'
import { loginOpen, account, qr, scan, accountError, accountBusy, retryLogin, closeLogin } from '@renderer/store/heartMode/account'
onBeforeUnmount(() => { closeLogin() })
</script>

<style lang="less" module>
.code { align-self: center; width: 216px; max-width: 100%; }
.actions { display: flex; gap: 10px; justify-content: flex-end; }
</style>

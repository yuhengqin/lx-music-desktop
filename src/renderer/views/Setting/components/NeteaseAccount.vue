<template>
  <dd :class="$style.account">
    <h3>{{ $t('heart_account') }}</h3>
    <p v-if="account.nickname !== null"><bdi>{{ account.nickname }}</bdi> · {{ $t(account.ready ? 'heart_ready' : 'heart_unready') }}</p>
    <p v-else>{{ $t('heart_preference') }}</p>
    <p v-if="account.nickname && !account.persistent">{{ $t('heart_memory') }}</p>
    <p v-if="account.clearPending" role="status">{{ $t('heart_clearFailed') }}</p>
    <p v-else-if="accountError && accountError !== 'cancel'" role="status">{{ $t('heart_' + accountError) }}</p>
    <base-btn v-if="account.nickname === null" min :disabled="accountBusy" @click="openLogin()">{{ $t('heart_scan') }}</base-btn>
    <base-btn v-if="account.clearPending" min :disabled="accountBusy" @click="logout()">{{ $t('heart_retryClear') }}</base-btn>
    <template v-else>
      <base-btn v-if="!account.ready && (account.nickname || accountError)" min :disabled="accountBusy" @click="checkAccount(true)">{{ $t('heart_refresh') }}</base-btn>
      <base-btn v-if="account.nickname || accountError === 'storage'" min :disabled="accountBusy" @click="logout()">{{ $t('heart_logout') }}</base-btn>
    </template>
  </dd>
</template>

<script setup>
import { logout } from '@renderer/core/player/heartMode'
import { account, accountError, accountBusy, checkAccount, openLogin } from '@renderer/store/heartMode/account'
if (!accountBusy.value && !account.value.ready) void checkAccount()
</script>

<style lang="less" module>
.account {
  padding-bottom: 14px;
  p { line-height: 1.6; overflow-wrap: anywhere; }
  button { margin: 8px 8px 0 0; min-height: 26px; }
  button:focus-visible { outline: 2px solid var(--color-primary); }
}
</style>

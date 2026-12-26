import { ref, shallowRef } from '@common/utils/vueTools'
import type { Account, Command, HeartError, Reply } from '@common/types/heartMode'
import { netease } from '@renderer/utils/ipc'

export const account = shallowRef<Account>({ nickname: null, persistent: false, ready: false, revision: 0 })
export const accountError = ref<HeartError>()
export const loginOpen = ref(false)
export const qr = ref('')
export const scan = ref<'create' | 'wait' | 'confirm' | 'expired' | 'error'>('create')
export const accountBusy = ref(false)
let requestId = 0
let timer: NodeJS.Timeout | undefined
let resolveLogin: ((ready: boolean) => void) | undefined

export const call = async(command: Command): Promise<Reply> => {
  const id = ++requestId
  const owner = account.value
  const result = await netease(command).catch((): Reply => ({ account: account.value, error: 'network' }))
  // 独立的红心同步可能先发现身份失效。旧推荐的账号快照不能覆盖它。
  const stale = (command.op === 'recommend' || command.op === 'seed') && owner !== account.value
  if (id !== requestId || stale) return { account: account.value, error: 'cancel' }
  account.value = result.account
  if (!['seed', 'recommend', 'cancel'].includes(command.op) || !result.account.ready) accountError.value = result.error
  return result
}

let checking: { id: number, result: Promise<Reply> } | undefined
export const checkAccount = async(refresh = false) => {
  // 启动时顶栏和心动模式可能同时查询账号。取消或换号后不再复用旧请求。
  if (!refresh && checking?.id === requestId) return checking.result
  accountBusy.value = true
  const result = call({ op: refresh ? 'refresh' : 'status' })
  const current = checking = { id: requestId, result }
  try {
    return await result
  } finally {
    if (checking === current) {
      checking = undefined
      accountBusy.value = false
    }
  }
}

export const closeLogin = (success = false) => {
  clearTimeout(timer)
  if (loginOpen.value && !success) void call({ op: 'cancel' })
  qr.value = ''
  loginOpen.value = false
  resolveLogin?.(success)
  resolveLogin = undefined
}

export const startScan = async(create = true) => {
  clearTimeout(timer)
  if (create) {
    scan.value = 'create'
    qr.value = ''
  }
  const reply = await call({ op: create ? 'create' : 'poll' })
  if (!loginOpen.value || reply.error === 'cancel') return
  if (reply.error) {
    scan.value = 'error'
    qr.value = ''
    return
  }
  if (reply.code === 803) {
    closeLogin(true)
    return
  }
  if (reply.code === 800) {
    qr.value = ''
    scan.value = 'expired'
    return
  }
  if (reply.qr) qr.value = reply.qr
  scan.value = reply.code === 802 ? 'confirm' : 'wait'
  // 已被替换的扫码请求会在上方按 cancel 返回。
  // eslint-disable-next-line require-atomic-updates
  timer = setTimeout(() => { void startScan(false) }, 1800)
}

export const openLogin = async() => {
  if (loginOpen.value) return false
  loginOpen.value = true
  void startScan()
  return new Promise<boolean>(resolve => { resolveLogin = resolve })
}

export const retryLogin = async() => {
  if (account.value.nickname === null) return startScan()
  if ((await checkAccount(true)).account.ready) closeLogin(true)
}

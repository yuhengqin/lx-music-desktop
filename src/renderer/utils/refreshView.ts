import { computed, onBeforeUnmount, onMounted, shallowRef } from '@common/utils/vueTools'

export interface RefreshHandler {
  can: boolean | (() => boolean)
  busy: boolean | (() => boolean)
  run: () => Promise<void>
}

interface ActiveRefreshHandler {
  handler: RefreshHandler
  token: symbol
}

const active = shallowRef<ActiveRefreshHandler | null>(null)
const running = shallowRef(false)

const evaluate = (value: boolean | (() => boolean)) => typeof value === 'function' ? value() : value

export const refreshViewState = computed(() => {
  const item = active.value
  if (!item) return { registered: false, can: false, busy: false }
  return {
    registered: true,
    can: !!evaluate(item.handler.can),
    busy: running.value || !!evaluate(item.handler.busy),
  }
})

/** 当前路由视图挂载时注册自己的刷新处理器，卸载时只解除自己的注册。 */
export const useRefreshHandler = (handler: RefreshHandler) => {
  const token: symbol = Symbol('refresh-view')
  onMounted(() => {
    active.value = { handler, token }
  })
  onBeforeUnmount(() => {
    if (active.value?.token === token) active.value = null
  })
}

export const runRefresh = async() => {
  const item = active.value
  if (!item || running.value) return
  if (!evaluate(item.handler.can) || evaluate(item.handler.busy)) return
  running.value = true
  try {
    await item.handler.run()
  } finally {
    running.value = false
  }
}

import { watch, type Ref } from '@common/utils/vueTools'

// 悬停或右键弹出的菜单不一定持有焦点。按打开顺序记录关闭动作，
// 由全局 Esc 处理器接手未被菜单内部键盘事件消费的按键。
const popups = new Set<() => void>()

export const usePopupEscape = (visible: Ref<boolean>, close: () => void) => {
  watch(visible, (show, _, cleanup) => {
    if (!show) return
    popups.add(close)
    cleanup(() => { popups.delete(close) })
  })
}

export const closeLastPopup = () => {
  const close = [...popups].at(-1)
  if (!close) return false
  close()
  return true
}

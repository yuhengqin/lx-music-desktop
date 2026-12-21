import { onBeforeUnmount, onMounted } from '@common/utils/vueTools'
import { goBack } from '@renderer/utils/navigation'

export default () => {
  const handle_key_backspace_down = (event: LX.KeyDownEevent) => {
    const keyboardEvent = event.event
    if (keyboardEvent && (keyboardEvent.repeat || keyboardEvent.isComposing || (keyboardEvent.target as HTMLElement)?.classList.contains('key-bind'))) return
    // 模态窗口打开时底层页面不响应 Backspace。
    if (document.querySelector('[data-lx-modal]')) return
    goBack()
  }
  onMounted(() => {
    window.key_event.on('key_backspace_down', handle_key_backspace_down)
  })

  onBeforeUnmount(() => {
    window.key_event.off('key_backspace_down', handle_key_backspace_down)
  })
}

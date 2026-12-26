import { ref, watch } from '@common/utils/vueTools'
import { appSetting } from '@renderer/store/setting'
import { sendOpenAPIAction } from '@renderer/utils/ipc'
import { openAPI } from '@renderer/store'
import { setDisableAutoPauseBySource } from '@renderer/core/lyric'

export default () => {
  const ready = ref(false)
  const getConfig = () => ({
    port: appSetting['openAPI.port'],
    bindLan: appSetting['openAPI.bindLan'],
  })
  watch(() => {
    // 重开窗口时主进程可能仍在监听。区分未初始化和停用，首次就绪也要同步停用状态。
    if (!ready.value) return
    // 停用期间编辑端口或监听范围，不应取消尚未返回的停用结果。
    return appSetting['openAPI.enable'] ? getConfig() : null
  }, async(config, _, onCleanup) => {
    let current = true
    onCleanup(() => { current = false })
    const status = await sendOpenAPIAction({
      action: 'enable',
      data: { enable: !!config, ...(config ?? getConfig()) },
    }).catch((error: unknown) => ({
      status: false,
      address: '',
      message: error instanceof Error ? error.message : String(error),
    }))
    if (!current) return
    openAPI.address = status.address
    openAPI.message = status.message
    setDisableAutoPauseBySource(status.status, 'openAPI')
  })

  return () => { ready.value = true }
}

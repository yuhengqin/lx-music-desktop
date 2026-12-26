import { onBeforeUnmount } from '@common/utils/vueTools'
import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { rendererInvoke } from '@common/rendererIpc'
import { playInfo } from '@renderer/store/player/state'
import { getActiveSearchId, trimListCache } from '@renderer/store/list/listManage/cache'
import { PlatformLruCache } from '@renderer/store/search/platformCache'
import { releaseIdleWorker } from '@renderer/worker/utils'

// 短暂切窗保留热数据。长期隐藏时仅处理可重建的缓存，播放序列、下载任务和写入由各自模块持有。
export default () => {
  let timer: ReturnType<typeof setTimeout>
  const trim = (deep: boolean) => {
    if (!document.hidden) return
    PlatformLruCache.trimExpired()
    const display = trimListCache()
    void rendererInvoke(PLAYER_EVENT_NAME.list_trim, { playing: playInfo.playerListId, display, search: getActiveSearchId() })
      .catch(err => { console.warn('释放歌单缓存失败', err) })
    if (deep) {
      for (const worker of [window.lx.worker.main, window.lx.worker.download]) {
        void releaseIdleWorker(worker).catch(err => { console.warn('核对后台任务失败', err) })
      }
    }
    timer = setTimeout(() => { trim(true) }, deep ? 120_000 : 90_000)
  }
  const changed = () => {
    clearTimeout(timer)
    if (document.hidden) timer = setTimeout(() => { trim(false) }, 30_000)
  }
  changed()
  document.addEventListener('visibilitychange', changed)
  onBeforeUnmount(() => {
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', changed)
  })
}

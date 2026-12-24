import { DATA_KEYS, STORE_NAMES } from '@common/constants'
import { WIN_MAIN_RENDERER_EVENT_NAME } from '@common/ipcNames'
import { mainOn, mainHandle } from '@common/mainIpc'
import { log } from '@common/utils'
import getStore from '@main/utils/store'

// 队列可能包含数百首歌曲。进度等小字段更新时无需重写整份队列。
const dataStore = (key: string) => key === DATA_KEYS.heartQueue
  ? getStore(STORE_NAMES.HEART_QUEUE, true, false)
  : getStore(STORE_NAMES.DATA)

export default () => {
  mainHandle<string, any>(WIN_MAIN_RENDERER_EVENT_NAME.get_data, ({ params: path }) => {
    return dataStore(path).get(path) as any
  })

  mainOn<{
    path: string
    data: any
  }>(WIN_MAIN_RENDERER_EVENT_NAME.save_data, ({ params: { path, data } }) => {
    if (path === DATA_KEYS.playInfo || path === DATA_KEYS.heartProgress) {
      void dataStore(path).setAsync(path, data, { immediate: data == null }).catch(err => { log.error('保存播放进度失败', err) })
    } else dataStore(path).set(path, data)
  })

  mainHandle<{ path: string, data: any }, boolean>(WIN_MAIN_RENDERER_EVENT_NAME.save_data_commit, async({ params: { path, data } }) => {
    await dataStore(path).setAsync(path, data, { immediate: true })
    return true
  })
}

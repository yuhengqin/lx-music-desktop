import { apiSource, qualityList, userApi } from '@renderer/store'
import { appSetting, setApiSource } from '@renderer/store/setting'
import { setUserApi as setUserApiAction } from '@renderer/utils/ipc'
import musicSdk from '@renderer/utils/musicSdk'
import apiSourceInfo from '@renderer/utils/musicSdk/api-source-info'

let prevId: string | undefined
export const setUserApi = async(apiId: string) => {
  if (prevId == apiId) return
  prevId = apiId
  // 切回同一个 ID 也要创建新的初始化任务，旧回调只能结束自己的等待。
  if (!window.lx.apiInitPromise[1]) window.lx.apiInitPromise[2](false)
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const init: typeof window.lx.apiInitPromise = [promise, false, result => {
    init[1] = true
    resolve(result)
  }]
  window.lx.apiInitPromise = init
  userApi.status = false
  userApi.apis = {}

  if (/^user_api/.test(apiId)) {
    qualityList.value = {}
    userApi.message = 'initing'

    try {
      await setUserApiAction(apiId)
    } catch (err) {
      if (window.lx.apiInitPromise !== init) return
      init[2](false)
      userApi.message = undefined
      console.log(err)
      const api = apiSourceInfo.find(api => !api.disabled)
      apiSource.value = api?.id ?? null
      if (api && api.id != appSetting['common.apiSource']) setApiSource(api.id)
      return
    }
    if (window.lx.apiInitPromise !== init) return
    apiSource.value = apiId
  } else {
    userApi.message = undefined
    // @ts-expect-error
    qualityList.value = musicSdk.supportQuality[apiId] ?? {}
    apiSource.value = apiId
    void setUserApiAction(apiId)
    init[2](!!apiId)
  }

  if (apiId != appSetting['common.apiSource']) setApiSource(apiId)
}

import { closeWindow } from './main'
import { getUserApis, importApi as handleImportApi, removeApi as handleRemoveApi, setAllowShowUpdateAlert as saveAllowShowUpdateAlert } from './utils'
import { loadApi, setAllowShowUpdateAlert as setRendererEventAllowShowUpdateAlert, init } from './rendererEvent/rendererEvent'

let userApiId: string | null
let selection = 0

export const getApiList = getUserApis

export const importApi = async(script: string): Promise<LX.UserApi.ImportUserApi> => {
  return {
    apiInfo: await handleImportApi(script),
    apiList: getUserApis(),
  }
}
export const removeApi = async(ids: string[]): Promise<LX.UserApi.UserApiInfo[]> => {
  // 写入成功后再停用当前脚本，失败时原选择仍可继续使用。
  handleRemoveApi(ids)
  if (userApiId && ids.includes(userApiId)) {
    selection++
    userApiId = null
    await closeWindow().catch(error => {
      console.warn('音源已移除，清理脚本窗口失败', error)
    })
  }
  return getUserApis()
}

export const setApi = async(id: string) => {
  const current = ++selection
  if (userApiId) {
    userApiId = null
    await closeWindow()
  }
  if (current !== selection) return
  const apiList = getUserApis()
  if (!apiList.some(a => a.id === id)) return
  userApiId ||= id
  await loadApi(id, () => current === selection)
}

export const setAllowShowUpdateAlert = (id: string, enable: boolean) => {
  saveAllowShowUpdateAlert(id, enable)
  setRendererEventAllowShowUpdateAlert(id, enable)
}


export * from './rendererEvent/rendererEvent'

export default () => {
  init()

  global.lx.event_app.on('main_window_close', () => {
    selection++
    void closeWindow()
  })
}

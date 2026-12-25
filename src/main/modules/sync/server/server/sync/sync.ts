import { FeaturesList } from '../../../../../../common/constants_sync'
import { featureVersion, modules } from '../../modules'


export const syncFeature = async(socket: LX.Sync.Server.Socket, name: keyof LX.Sync.EnabledFeatures) => {
  try {
    await modules[name].sync(socket)
  } catch (error) {
    socket.moduleReadys[name] = false
    // 用户在选择同步方向时取消的只是当前模块。
    if (!(error instanceof Error) || error.message !== 'cancel') throw error
    socket.feature[name] = false
  }
}

export const sync = async(socket: LX.Sync.Server.Socket) => {
  let disconnected = false
  socket.onClose(() => {
    disconnected = true
  })
  const enabledFeatures = await socket.remote.getEnabledFeatures('desktop-app', featureVersion)

  if (disconnected) throw new Error('disconnected')
  for (const moduleName of FeaturesList) {
    if (enabledFeatures[moduleName]) {
      socket.feature[moduleName] = enabledFeatures[moduleName]
      await syncFeature(socket, moduleName)
    }
    if (disconnected) throw new Error('disconnected')
  }
  await socket.remote.finished()
}

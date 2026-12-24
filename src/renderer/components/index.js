import { defineAsyncComponent } from 'vue'
import upperFirst from 'lodash/upperFirst'
import camelCase from 'lodash/camelCase'

// 在打包时排除异步组件及其内部组件。
const requireComponent = require.context('./', true, /^\.\/(?!layout\/(?:PlayDetail\/|(?:ChangeLog|Update|Pact|SyncMode|SyncAuthCode)Modal\.vue$)|common\/(?:SoundEffectBtn\/|(?:DownloadModal|DownloadMultipleModal|ListAddModal|PlayQueue)\.vue$)).*\.vue$/)

const vueFileRxp = /\.vue$/

export default app => {
  requireComponent.keys().forEach(fileName => {
    const filePath = fileName.replace(/^\.\//, '')

    if (!filePath.split('/').every((path, index, arr) => {
      const char = path.charAt(0)
      return vueFileRxp.test(path) || char.toUpperCase() !== char || arr[index + 1] == 'index.vue'
    })) return

    const componentConfig = requireComponent(fileName)

    let componentName = upperFirst(camelCase(filePath.replace(/\.\w+$/, '')))

    if (componentName.endsWith('Index')) componentName = componentName.replace(/Index$/, '')

    app.component(componentName, componentConfig.default || componentConfig)
  })

  app.component('LayoutPlayDetail', defineAsyncComponent(() => import(/* webpackChunkName: "layout-play-detail" */ './layout/PlayDetail/index.vue')))
  app.component('LayoutChangeLogModal', defineAsyncComponent(() => import(/* webpackChunkName: "layout-change-log-modal" */ './layout/ChangeLogModal.vue')))
  app.component('LayoutUpdateModal', defineAsyncComponent(() => import(/* webpackChunkName: "layout-update-modal" */ './layout/UpdateModal.vue')))
  app.component('LayoutPactModal', defineAsyncComponent(() => import(/* webpackChunkName: "layout-pact-modal" */ './layout/PactModal.vue')))
  app.component('LayoutSyncModeModal', defineAsyncComponent(() => import(/* webpackChunkName: "layout-sync-mode-modal" */ './layout/SyncModeModal.vue')))
  app.component('LayoutSyncAuthCodeModal', defineAsyncComponent(() => import(/* webpackChunkName: "layout-sync-auth-code-modal" */ './layout/SyncAuthCodeModal.vue')))
  app.component('CommonSoundEffectBtn', defineAsyncComponent(() => import(/* webpackChunkName: "common-sound-effect-btn" */ './common/SoundEffectBtn/index.vue')))
  app.component('CommonDownloadModal', defineAsyncComponent(() => import(/* webpackChunkName: "common-download-modal" */ './common/DownloadModal.vue')))
  app.component('CommonDownloadMultipleModal', defineAsyncComponent(() => import(/* webpackChunkName: "common-download-multiple-modal" */ './common/DownloadMultipleModal.vue')))
  app.component('CommonListAddModal', defineAsyncComponent(() => import(/* webpackChunkName: "common-list-add-modal" */ './common/ListAddModal.vue')))
  app.component('CommonPlayQueue', defineAsyncComponent(() => import(/* webpackChunkName: "common-play-queue" */ './common/PlayQueue.vue')))
}

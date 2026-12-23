import Dialog from './Dialog.vue'
import { createApp } from 'vue'


const defaultOptions = {
  message: '',
  teleport: '#root',
  showCancel: false,
  cancelButtonText: '',
  confirmButtonText: '',
  alternateButtonText: '',
  confirmDescription: '',
  alternateDescription: '',
  dialogLabel: '',
  selection: false,
}

export const dialog = function(options) {
  const {
    message, showCancel, cancelButtonText, confirmButtonText, alternateButtonText,
    confirmDescription, alternateDescription, dialogLabel, teleport, selection,
  } = Object.assign({}, defaultOptions, typeof options == 'string' ? { message: options } : options || {})
  return new Promise((resolve, reject) => {
    const previousFocus = alternateButtonText ? document.activeElement : null
    let app = createApp(Dialog, {
      afterLeave() {
        app?.unmount()
        app = null
        if (previousFocus instanceof window.HTMLElement && previousFocus.isConnected && !previousFocus.matches(':disabled')) previousFocus.focus()
      },
    })

    let instance = app.mount(document.createElement('div'))

    // 属性设置
    instance.visible = true
    instance.message = message
    instance.showCancel = showCancel
    instance.cancelButtonText = cancelButtonText
    instance.confirmButtonText = confirmButtonText
    instance.alternateButtonText = alternateButtonText
    instance.confirmDescription = confirmDescription
    instance.alternateDescription = alternateDescription
    instance.dialogLabel = dialogLabel
    instance.teleport = teleport
    instance.selection = selection

    // 挂载
    document.getElementById('container').appendChild(instance.$el)

    instance.handleCancel = () => {
      instance.visible = false
      resolve(false)
    }

    instance.handleComfirm = () => {
      instance.visible = false
      resolve(true)
    }
    instance.handleAlternate = () => {
      instance.visible = false
      resolve('alternate')
    }
  })
}

dialog.confirm = options => dialog(
  typeof options == 'string'
    ? { message: options, showCancel: true }
    : { ...options, showCancel: true },
)

dialog.choose = options => dialog({ ...options, showCancel: true })

const dialogPlugin = {
  install(Vue, options) {
    Vue.config.globalProperties.$dialog = dialog
  },
}

export default dialogPlugin

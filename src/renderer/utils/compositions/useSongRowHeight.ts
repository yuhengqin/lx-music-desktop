import { onBeforeUnmount, ref, watch } from '@common/utils/vueTools'
import { isFullscreen } from '@renderer/store'
import { appSetting } from '@renderer/store/setting'

// 从当前样式取得密度和生效字号，虚拟列表、主行和音源展开区共用同一个整数行高。
export const useSongRowHeight = () => {
  const measure = () => {
    const root = getComputedStyle(document.documentElement)
    const base = Number(root.getPropertyValue('--song-row-base'))
    return Math.ceil(base * parseFloat(root.fontSize) / 16)
  }
  const height = ref(measure())
  const update = () => { height.value = measure() }
  watch([isFullscreen, () => appSetting['common.fontSize']], update, { flush: 'post' })
  window.addEventListener('resize', update)
  onBeforeUnmount(() => { window.removeEventListener('resize', update) })
  return height
}

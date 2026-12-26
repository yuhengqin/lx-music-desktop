import { ref, shallowRef, watch, onBeforeUnmount } from '@common/utils/vueTools'
import { playListById } from '@renderer/core/player'
import { replaceListMusic } from '@renderer/store/list/action'
import { playMusicInfo } from '@renderer/store/player/state'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'

export default (props, list) => {
  const isShowMusicToggleModal = ref(false)
  const musicInfo = shallowRef(null)
  const t = useI18n()
  let target

  const handleShowMusicToggleModal = (song) => {
    target = { listId: props.listId, oldId: song.id, source: list.value }
    musicInfo.value = song
    isShowMusicToggleModal.value = true
  }

  const close = () => {
    target = null
    isShowMusicToggleModal.value = false
  }
  const isCurrent = selection => selection && selection === target && isShowMusicToggleModal.value &&
    props.listId === selection.listId && selection.source === list.value &&
    (Array.isArray(list.value) ? list.value.some(song => song.id === selection.oldId) : list.value.active)
  watch(() => [props.listId, list.value], () => {
    if (target && !isCurrent(target)) close()
  }, { flush: 'sync' })
  onBeforeUnmount(close)

  let checking
  const toggleSource = async(toggleMusicInfo) => {
    const selection = target
    if (!isCurrent(selection)) return close()
    if (checking === selection || !toggleMusicInfo?.id || toggleMusicInfo.id === selection.oldId) return
    checking = selection
    const { listId, oldId, source } = selection
    try {
      const replaceDuplicate = Array.isArray(source)
        ? source.some(song => song.id === toggleMusicInfo.id)
        : await source.index(toggleMusicInfo.id) >= 0
      if (!isCurrent(selection)) return
      if (replaceDuplicate && !await dialog.confirm({
        message: t('music_toggle_duplicate_tip'),
        cancelButtonText: t('cancel_button_text'),
        confirmButtonText: t('confirm_button_text'),
      })) return
      if (!isCurrent(selection)) return
      close()
      await replaceListMusic({
        listId,
        oldId,
        musicInfo: toggleMusicInfo,
        replaceDuplicate,
        ...(!Array.isArray(source) && { expectedRevision: source.revision }),
      })
    } catch (error) {
      if (!Array.isArray(source)) source.fail(error)
      else {
        console.warn('歌单换源失败', error)
        await dialog(t('toggle_source_failed'))
      }
      return
    } finally {
      if (checking === selection) checking = null
    }
    if (playMusicInfo.listId === listId && playMusicInfo.musicInfo?.id === oldId) {
      playListById(listId, toggleMusicInfo.id)
    }
  }

  return {
    isShowMusicToggleModal,
    selectedToggleMusicInfo: musicInfo,
    handleShowMusicToggleModal,
    toggleSource,
  }
}

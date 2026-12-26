import { addListMusics, setFetchingListStatus } from '@renderer/store/list/action'
import { showSelectDialog } from '@renderer/utils/ipc'

export const addLocalFile = async(listInfo: LX.List.MyListInfo) => {
  const { canceled, filePaths } = await showSelectDialog({
    title: window.i18n.t('lists__add_local_file_desc'),
    properties: ['openFile', 'multiSelections'],
    filters: [
      // https://support.google.com/chromebook/answer/183093
      // 3gp, .avi, .mov, .m4v, .m4a, .mp3, .mkv, .ogm, .ogg, .oga, .webm, .wav
      { name: 'Media File', extensions: ['mp3', 'flac', 'ogg', 'oga', 'wav', 'm4a'] },
      // { name: 'All Files', extensions: ['*'] },
    ],
  })
  if (canceled || !filePaths.length) return

  setFetchingListStatus(listInfo.id, true)
  try {
    // Worker 已限制并发并按选择顺序返回。一次提交可以避免每批顶部插入时反转顺序、重排整表。
    const musicInfos = await window.lx.worker.main.createLocalMusicInfos(filePaths)
    if (musicInfos.length) await addListMusics(listInfo.id, musicInfos)
    // Worker 保留重复项，写入时才去重。这里统计文件读取结果。
    return { read: musicInfos.length, failed: filePaths.length - musicInfos.length }
  } finally {
    setFetchingListStatus(listInfo.id, false)
  }
}

import { useRouter } from '@common/utils/vueRouter'
import musicSdk from '@renderer/utils/musicSdk'
import { clipboardWriteText, openUrl } from '@common/utils/electron'
import { appSetting } from '@renderer/store/setting'
import { formatMusicName, toOldMusicInfo } from '@renderer/utils'
import { addDislikeInfo, hasDislike } from '@renderer/core/dislikeList'
import { playNext } from '@renderer/core/player'
import { playMusicInfo } from '@renderer/store/player/state'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'
import { submitSearchText } from '@renderer/utils/searchNavigation'


export default () => {
  const router = useRouter()
  const t = useI18n()

  const handleSearch = info => {
    submitSearchText(router, `${info.name} ${info.singer}`).catch(error => { console.warn('搜索导航失败', error) })
  }

  const handleCopyName = song => {
    clipboardWriteText(formatMusicName(appSetting['download.fileName'], song.name, song.singer))
  }

  const handleOpenMusicDetail = minfo => {
    const url = musicSdk[minfo.source]?.getMusicDetailPageUrl?.(toOldMusicInfo(minfo))
    if (!url) return
    openUrl(url)
  }

  const handleDislikeMusic = async(minfo, pages) => {
    const confirm = await dialog.confirm({
      message: minfo.singer ? t('lists__dislike_music_singer_tip', { name: minfo.name, singer: minfo.singer }) : t('lists__dislike_music_tip', { name: minfo.name }),
      cancelButtonText: t('cancel_button_text_2'),
      confirmButtonText: t('confirm_button_text'),
    })
    if (!confirm || (pages && !await pages.check())) return
    await addDislikeInfo([{ name: minfo.name, singer: minfo.singer }])
    if (hasDislike(playMusicInfo.musicInfo)) {
      playNext(true)
    }
  }


  const handleNoDownloads = () => dialog(t('list__batch_action', { name: t('list__download'), count: 0 }))

  return {
    handleNoDownloads,
    handleSearch,
    handleCopyName,
    handleOpenMusicDetail,
    handleDislikeMusic,
  }
}

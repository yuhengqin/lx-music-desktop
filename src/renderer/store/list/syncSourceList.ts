import { setListUpdateTime } from '@renderer/utils/data'
import { isLegacySourceList, setFetchingListStatus, updateSourceListMusics, setUpdateTime } from './action'
import { userLists } from './state'
import { dialog } from '@renderer/plugins/Dialog'
import { getListDetailAll } from '@renderer/store/songList/action'
import { getListDetailAll as getBoardListAll } from '@renderer/store/leaderboard/action'
import { dateFormat } from '@common/utils/common'
import { reactive } from '@common/utils/vueTools'

const updatingLists = new Map<string, LX.List.UserListInfo>()
// 列表和首批歌曲分两步写入。首批写入失败时允许原地重试，不把空列表当成已收藏。
const incompleteCollections = reactive(new WeakSet<LX.List.UserListInfo>())
export const isCollectionIncomplete = (list: LX.List.UserListInfo) => incompleteCollections.has(list)

const fetchList = async(source: LX.OnlineSource, sourceListId: string) => {
  if (/^board__/.test(sourceListId)) {
    const id = sourceListId.replace(/^board__/, '')
    if (!id) throw new Error('id not defined: ' + sourceListId)
    return getBoardListAll(id, true, true)
  }
  return getListDetailAll(sourceListId, source, true, true)
}

const runUpdate = async(targetListInfo: LX.List.UserListInfo, mode: LX.List.SourceListUpdateMode | 'prompt', initialList?: LX.Music.MusicInfoOnline[]) => {
  const { id, source, sourceListId } = targetListInfo
  if (!source || !sourceListId || !userLists.includes(targetListInfo) || updatingLists.get(id) === targetListInfo) return
  updatingLists.set(id, targetListInfo)
  const isCurrent = () => updatingLists.get(id) === targetListInfo && userLists.includes(targetListInfo) &&
    targetListInfo.source === source && targetListInfo.sourceListId === sourceListId
  setFetchingListStatus(id, true)
  try {
    if (mode === 'prompt') {
      const isLegacy = await isLegacySourceList(id)
      if (!isCurrent()) return
      const t = window.i18n.t.bind(window.i18n)
      const prefix = sourceListId.startsWith('board__') ? 'leaderboard' : 'lists'
      const choice = await dialog.choose({
        dialogLabel: t(`${prefix}__sync_confirm_tip`, { name: targetListInfo.name }),
        message: isLegacy ? t(`${prefix}__sync_first_merge_tip`) : '',
        cancelButtonText: t('lists__sync_cancel'),
        alternateButtonText: t('lists__sync_overwrite'),
        alternateDescription: t(`${prefix}__sync_overwrite_tip`),
        confirmButtonText: t('lists__sync_merge'),
        confirmDescription: t(`${prefix}__sync_merge_tip`),
      })
      if (choice !== true && choice !== 'alternate') return
      mode = choice === 'alternate' ? 'overwrite' : 'merge'
    }
    if (!isCurrent()) return
    const musicInfos = initialList ?? await fetchList(source, sourceListId)
    if (!isCurrent()) return
    if (initialList) incompleteCollections.add(targetListInfo)
    const now = await updateSourceListMusics({ listId: id, source, sourceListId, musicInfos, mode })
    incompleteCollections.delete(targetListInfo)
    if (!isCurrent()) return
    await setListUpdateTime(id, now)
    if (!isCurrent()) return
    setUpdateTime(id, dateFormat(now))
    return targetListInfo
  } finally {
    if (updatingLists.get(id) === targetListInfo) {
      updatingLists.delete(id)
      setFetchingListStatus(id, false)
    }
  }
}

export default async(targetListInfo: LX.List.UserListInfo, initialList?: LX.Music.MusicInfoOnline[]) => {
  return runUpdate(targetListInfo, 'merge', initialList)
}

export const promptSyncSourceList = async(targetListInfo: LX.List.UserListInfo) => {
  try {
    await runUpdate(targetListInfo, 'prompt')
  } catch (error) {
    console.warn('来源列表更新失败', error)
    await dialog(window.i18n.t('refresh__failed'))
  }
}

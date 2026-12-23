import { setListUpdateTime } from '@renderer/utils/data'
import { isLegacySourceList, setFetchingListStatus, updateSourceListMusics, setUpdateTime } from './action'
import { userLists } from './state'
import { dialog } from '@renderer/plugins/Dialog'
import { getListDetailAll } from '@renderer/store/songList/action'
import { getListDetailAll as getBoardListAll } from '@renderer/store/leaderboard/action'
import { dateFormat } from '@common/utils/common'

const updatingLists = new Map<string, LX.List.UserListInfo>()

const fetchList = async(source: LX.OnlineSource, sourceListId: string) => {
  if (/^board__/.test(sourceListId)) {
    const id = sourceListId.replace(/^board__/, '')
    if (!id) throw new Error('id not defined: ' + sourceListId)
    return getBoardListAll(id, true, true)
  }
  return getListDetailAll(sourceListId, source, true, true)
}

const runUpdate = async(targetListInfo: LX.List.UserListInfo, mode: LX.List.SourceListUpdateMode | 'prompt', initialList?: LX.Music.MusicInfoOnline[], duplicate = false) => {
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
      const tip = duplicate ? 'duplicate_list_tip' : 'lists__sync_confirm_tip'
      const message = [t(tip, { name: targetListInfo.name }), t('lists__sync_modes_tip')]
      if (isLegacy) message.push(t('lists__sync_first_merge_tip'))
      const choice = await dialog.choose({
        message: message.join('\n\n'),
        dialogLabel: t('lists__sync'),
        cancelButtonText: t('lists__sync_cancel'),
        alternateButtonText: t('lists__sync_overwrite'),
        confirmButtonText: t('lists__sync_merge'),
      })
      if (choice !== true && choice !== 'alternate') return
      mode = choice === 'alternate' ? 'overwrite' : 'merge'
    }
    if (!isCurrent()) return
    const musicInfos = initialList ?? await fetchList(source, sourceListId)
    if (!isCurrent()) return
    const now = await updateSourceListMusics({ listId: id, source, sourceListId, musicInfos, mode })
    if (!isCurrent()) return
    await setListUpdateTime(id, now)
    setUpdateTime(id, dateFormat(now))
  } finally {
    if (updatingLists.get(id) === targetListInfo) {
      updatingLists.delete(id)
      setFetchingListStatus(id, false)
    }
  }
}

export default async(targetListInfo: LX.List.UserListInfo, initialList?: LX.Music.MusicInfoOnline[]) => {
  await runUpdate(targetListInfo, 'merge', initialList)
}

export const promptSyncSourceList = async(targetListInfo: LX.List.UserListInfo, duplicate = false) => {
  try {
    await runUpdate(targetListInfo, 'prompt', undefined, duplicate)
  } catch (error) {
    console.warn('来源列表更新失败', error)
    await dialog(window.i18n.t('refresh__failed'))
  }
}

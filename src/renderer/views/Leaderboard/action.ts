import { tempListMeta } from '@renderer/store/list/state'
import { collectSourceList } from '@renderer/store/list/collectSourceList'
import { getListDetail, getListDetailAll } from '@renderer/store/leaderboard/action'
import { setTempList } from '@renderer/store/list/action'
import { playList } from '@renderer/core/player/action'
import { LIST_IDS } from '@common/constants'
import { toMD5 } from '@renderer/utils'

export const getBoardListId = (id: string) => `board__${id}`

export const addSongListDetail = async(id: string, name: string, source: LX.OnlineSource): Promise<LX.List.UserListInfo | undefined> => {
  const listId = getBoardListId(id)
  return collectSourceList({
    name,
    id: `${source}_${toMD5(listId)}`,
    source,
    sourceListId: listId,
  }, async() => getListDetailAll(id, false, true))
}

export const playSongListDetail = async(id: string, list?: LX.Music.MusicInfoOnline[], index: number = 0) => {
  let isPlayingList = false
  // console.log(list)
  const listId = getBoardListId(id)
  if (!list?.length) list = (await getListDetail(id, 1)).list
  if (list?.length) {
    await setTempList(listId, [...list])
    playList(LIST_IDS.TEMP, index)
    isPlayingList = true
  }
  const fullList = await getListDetailAll(id)
  if (!fullList.length) return
  if (isPlayingList) {
    if (tempListMeta.id == listId) {
      await setTempList(listId, [...fullList])
    }
  } else {
    await setTempList(listId, [...fullList])
    playList(LIST_IDS.TEMP, index)
  }
}

import { playTempList } from '@renderer/core/player/listPlayback'
import { collectSourceList } from '@renderer/store/list/collectSourceList'
import { getListDetail, getListDetailAll } from '@renderer/store/leaderboard/action'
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
  await playTempList({
    id: getBoardListId(id),
    list: list?.length ? list : getListDetail(id, 1).then(result => result.list),
    index,
    loadAll: async() => getListDetailAll(id),
  })
}

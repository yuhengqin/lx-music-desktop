import { playTempList } from '@renderer/core/player/listPlayback'
import { collectSourceList } from '@renderer/store/list/collectSourceList'
import { getListDetail, getListDetailAll } from '@renderer/store/songList/action'
import { toMD5 } from '@renderer/utils'

const getListId = (id: string, source: LX.OnlineSource) => `${source}__${id}`

export const addSongListDetail = async(id: string, source: LX.OnlineSource, name?: string) => {
  const listId = getListId(id, source)
  return collectSourceList({
    name,
    id: `${source}_${toMD5(listId)}`,
    source,
    sourceListId: id,
  }, async() => getListDetailAll(id, source, false, true))
}

export const playSongListDetail = async(id: string, source: LX.OnlineSource, list?: LX.Music.MusicInfoOnline[], index: number = 0) => {
  await playTempList({
    id: getListId(id, source),
    list: list?.length ? list : getListDetail(id, source, 1).then(result => result.list),
    index,
    loadAll: async() => getListDetailAll(id, source),
  })
}

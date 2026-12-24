import { playTempList } from '@renderer/core/player/listPlayback'
import { getListDetail, getListDetailAll } from '@renderer/store/songList/action'

export default () => {
  return async(source: LX.OnlineSource, link: string, playIndex?: number) => {
    if (link == null) return
    try {
      const id = decodeURIComponent(link)
      await playTempList({
        id: `${source}__${id}`,
        list: getListDetail(id, source, 1).then(result => result.list),
        index: playIndex && playIndex > 0 ? playIndex - 1 : 0,
        loadAll: async() => getListDetailAll(id, source),
      })
    } catch (err) {
      console.error(err)
      throw new Error('Get play list failed.')
    }
  }
}

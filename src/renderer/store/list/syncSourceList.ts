import { setListUpdateTime } from '@renderer/utils/data'
import { setFetchingListStatus, overwriteListMusics, setUpdateTime } from './action'
import { getListDetailAll } from '@renderer/store/songList/action'
import { getListDetailAll as getBoardListAll } from '@renderer/store/leaderboard/action'
import { dateFormat } from '@common/utils/common'

const fetchList = async(source: LX.OnlineSource, sourceListId: string) => {
  if (/^board__/.test(sourceListId)) {
    const id = sourceListId.replace(/^board__/, '')
    if (!id) throw new Error('id not defined: ' + sourceListId)
    return getBoardListAll(id, true)
  }
  return getListDetailAll(sourceListId, source, true)
}

export default async(targetListInfo: LX.List.UserListInfo) => {
  const { id, source, sourceListId } = targetListInfo
  if (!source || !sourceListId) return
  setFetchingListStatus(id, true)
  try {
    const list = await fetchList(source, sourceListId)
    await overwriteListMusics({ listId: id, musicInfos: list })
    const now = Date.now()
    await setListUpdateTime(id, now)
    setUpdateTime(id, dateFormat(now))
  } finally {
    setFetchingListStatus(id, false)
  }
}

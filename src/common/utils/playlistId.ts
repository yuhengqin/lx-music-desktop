// 旧版将数值 ID 作为浮点参数写入 SQLite 的 TEXT 列。沿用已落盘的键，区分数字 7 和字符串 '7'。
// 与历史备份相同，仅接受可无损表示的整数。歌曲元数据中的 songId 不属于歌单成员键。
export const storedId = (id: string | number): string => {
  if (typeof id !== 'number') return id
  if (!Number.isSafeInteger(id)) throw new Error('Invalid numeric playlist or music ID')
  return id.toFixed(1)
}

export const storedEdit = (edit: LX.List.SourceListManualEdit): LX.List.SourceListManualEdit => ({
  ...edit,
  listId: storedId(edit.listId),
  addedIds: edit.addedIds.map(storedId),
  removedIds: edit.removedIds.map(storedId),
})

// 酷我历史搜索结果用数字 0 表示未提供时长，和备份导入的约定一致。
export const storedInterval = (interval: string | number | null | undefined) => {
  if (interval == null || interval === 0) return null
  if (typeof interval !== 'string') throw new Error('Invalid music interval')
  return interval
}

export const storedListInfo = <T extends { id: string, sourceListId?: string | null }>(list: T): T => ({
  ...list,
  id: storedId(list.id),
  ...(typeof list.sourceListId === 'number' ? { sourceListId: String(list.sourceListId) } : {}),
})

export const needsStoredSong = (song: LX.Music.MusicInfo) =>
  typeof song.id === 'number' || song.interval === undefined || typeof song.interval === 'number'

// 只复制确实含历史字段的记录，常规整单加载及编辑沿用原数组和歌曲。
export const storedSong = (song: LX.Music.MusicInfo): LX.Music.MusicInfo =>
  needsStoredSong(song)
    ? { ...song, id: storedId(song.id), interval: storedInterval(song.interval) }
    : song

export const storedSongs = (songs: LX.Music.MusicInfo[]) => {
  const first = songs.findIndex(needsStoredSong)
  if (first < 0) return songs
  const copy = songs.slice()
  for (let i = first; i < copy.length; i++) copy[i] = storedSong(copy[i])
  return copy
}

// 历史文件和对端原文仍按其原始字节校验。仅在合并工作副本中统一成员身份。
export const storedListData = (data: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  defaultList: storedSongs(data.defaultList),
  loveList: storedSongs(data.loveList),
  userList: data.userList.map(list => ({ ...storedListInfo(list), list: storedSongs(list.list) })),
})

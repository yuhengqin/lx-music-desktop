// import { throttle } from '@common/utils'

import { filterFileName, similar, arrPushByPosition, arrShuffle } from '@common/utils/common'
import { getFileStats, joinPath, saveStrToFile } from '@common/utils/nodejs'
import { createLocalMusicInfo } from '@renderer/utils/music'


const getIntv = (musicInfo: LX.Music.MusicInfo) => {
  if (!musicInfo.interval) return 0
  // if (musicInfo._interval) return musicInfo._interval
  let intvArr = musicInfo.interval.split(':')
  let intv = 0
  let unit = 1
  while (intvArr.length) {
    intv += parseInt(intvArr.pop()!) * unit
    unit *= 60
  }
  return intv
}

export type SortFieldName = 'name' | 'singer' | 'albumName' | 'interval' | 'source'
export type SortFieldType = 'up' | 'down' | 'random'
/**
 * 排序歌曲
 * @param list 歌曲列表
 * @param sortType 排序类型
 * @param fieldName 排序字段
 * @param localeId 排序语言
 * @returns
 */
export const sortListMusicInfo = async(list: LX.Music.MusicInfo[], sortType: SortFieldType, fieldName: SortFieldName, localeId: string) => {
  // console.log(sortType, fieldName, localeId)
  // const locale = new Intl.Locale(localeId)
  switch (sortType) {
    case 'random':
      arrShuffle(list)
      break
    case 'up':
      if (fieldName == 'interval') {
        list.sort((a, b) => {
          if (a.interval == null) {
            return b.interval == null ? 0 : -1
          } else return b.interval == null ? 1 : getIntv(a) - getIntv(b)
        })
      } else {
        switch (fieldName) {
          case 'name':
          case 'singer':
          case 'source':
            list.sort((a, b) => {
              if (a[fieldName] == null) {
                return b[fieldName] == null ? 0 : -1
              } else return b[fieldName] == null ? 1 : a[fieldName].localeCompare(b[fieldName], localeId)
            })
            break
          case 'albumName':
            list.sort((a, b) => {
              if (a.meta.albumName == null) {
                return b.meta.albumName == null ? 0 : -1
              } else return b.meta.albumName == null ? 1 : a.meta.albumName.localeCompare(b.meta.albumName, localeId)
            })
            break
        }
      }
      break
    case 'down':
      if (fieldName == 'interval') {
        list.sort((a, b) => {
          if (a.interval == null) {
            return b.interval == null ? 0 : 1
          } else return b.interval == null ? -1 : getIntv(b) - getIntv(a)
        })
      } else {
        switch (fieldName) {
          case 'name':
          case 'singer':
          case 'source':
            list.sort((a, b) => {
              if (a[fieldName] == null) {
                return b[fieldName] == null ? 0 : 1
              } else return b[fieldName] == null ? -1 : b[fieldName].localeCompare(a[fieldName], localeId)
            })
            break
          case 'albumName':
            list.sort((a, b) => {
              if (a.meta.albumName == null) {
                return b.meta.albumName == null ? 0 : 1
              } else return b.meta.albumName == null ? -1 : b.meta.albumName.localeCompare(a.meta.albumName, localeId)
            })
            break
        }
      }
      break
  }
  return list
}

const variantRxp = /(\(|（).+(\)|）)/g
const variantRxp2 = /\s|'|\.|,|，|&|"|、|\(|\)|（|）|`|~|-|<|>|\||\/|\]|\[/g
/**
 * 过滤列表内重复的歌曲
 * @param list 歌曲列表
 * @param isFilterVariant 是否过滤 Live Explicit 等歌曲名
 * @returns
 */
export const filterDuplicateMusic = async(list: LX.Music.MusicInfo[], isFilterVariant: boolean = true) => {
  type ListMapValue = Array<{ id: string, index: number, musicInfo: LX.Music.MusicInfo }>
  const listMap = new Map<string, ListMapValue>()
  const duplicateList = new Set<string>()
  const handleFilter = (name: string, index: number, musicInfo: LX.Music.MusicInfo) => {
    if (listMap.has(name)) {
      const targetMusicInfo = listMap.get(name)
      targetMusicInfo!.push({
        id: musicInfo.id,
        index,
        musicInfo,
      })
      duplicateList.add(name)
    } else {
      listMap.set(name, [{
        id: musicInfo.id,
        index,
        musicInfo,
      }])
    }
  }
  if (isFilterVariant) {
    list.forEach((musicInfo, index) => {
      let musicInfoName = musicInfo.name.toLowerCase().replace(variantRxp, '').replace(variantRxp2, '')
      musicInfoName ||= musicInfo.name.toLowerCase().replace(/\s+/g, '')
      handleFilter(musicInfoName, index, musicInfo)
    })
  } else {
    list.forEach((musicInfo, index) => {
      const musicInfoName = musicInfo.name.toLowerCase().trim()
      handleFilter(musicInfoName, index, musicInfo)
    })
  }
  // console.log(duplicateList)
  const duplicateNames = Array.from(duplicateList)
  duplicateNames.sort((a, b) => a.localeCompare(b))
  return duplicateNames.map(name => listMap.get(name)!).flat()
}

export interface SearchListMusicField {
  id: string
  name: string
  singer: string
  albumName: string
}

export interface SearchListMusicMatch {
  id: string
  index: number
}

const indexSearchItem = ({ id, name, singer, albumName }: SearchListMusicField, index: number) => {
  const combined = name + singer + albumName
  return {
    id,
    index,
    nameLower: name.toLowerCase(),
    singerLower: singer.toLowerCase(),
    albumLower: albumName.toLowerCase(),
    combined,
    combinedLower: combined.toLowerCase(),
  }
}

type CachedSearchItem = ReturnType<typeof indexSearchItem>
const LIST_SEARCH_CACHE_LIMIT = 10
const searchCache = new Map<string, { version: number, items: CachedSearchItem[] }>()

const isSubsequence = (needleLower: string, haystackLower: string): boolean => {
  let matched = 0
  for (let i = 0; i < haystackLower.length && matched < needleLower.length; i++) {
    if (haystackLower[i] === needleLower[matched]) matched++
  }
  return matched === needleLower.length
}

const searchItems = (items: CachedSearchItem[], text: string) => {
  const textLower = text.toLowerCase()
  const names: CachedSearchItem[] = []
  const singers: CachedSearchItem[] = []
  const albums: CachedSearchItem[] = []
  const fuzzy: Array<{ item: CachedSearchItem, score: number }> = []
  for (const item of items) {
    if (item.nameLower.includes(textLower)) names.push(item)
    else if (item.singerLower.includes(textLower)) singers.push(item)
    else if (item.albumLower.includes(textLower)) albums.push(item)
    else if (isSubsequence(textLower, item.combinedLower)) {
      fuzzy.push({ item, score: similar(text, item.combined) })
    }
  }
  fuzzy.sort((a, b) => b.score - a.score)
  return names.concat(singers, albums, fuzzy.map(match => match.item))
}

export const searchListMusic = (list: LX.Music.MusicInfo[], text: string) => {
  const items = list.map(({ id, name, singer, meta }, index) =>
    indexSearchItem({ id, name, singer, albumName: meta?.albumName ?? '' }, index))
  return searchItems(items, text).map(({ index }) => list[index])
}

export const searchListMusicCached = ({ listId, version, text, items }: {
  listId: string
  version: number
  text: string
  items?: SearchListMusicField[]
}): { hit: boolean, results: SearchListMusicMatch[] } => {
  const entry = items ? { version, items: items.map(indexSearchItem) } : searchCache.get(listId)
  if (!entry || entry.version !== version) return { hit: false, results: [] }

  searchCache.delete(listId)
  searchCache.set(listId, entry)
  if (searchCache.size > LIST_SEARCH_CACHE_LIMIT) searchCache.delete(searchCache.keys().next().value!)
  return { hit: true, results: searchItems(entry.items, text).map(({ id, index }) => ({ id, index })) }
}

/**
 * 创建排序后的列表
 * @param list 原始列表
 * @param position 新位置
 * @param ids 要调整顺序的歌曲id
 * @returns
 */
export const createSortedList = (list: LX.Music.MusicInfo[], position: number, ids: string[]) => {
  const infos: LX.Music.MusicInfo[] = []
  const map = new Map<string, LX.Music.MusicInfo>()
  for (const item of list) map.set(item.id, item)
  for (const id of ids) {
    const music = map.get(id)
    if (!music) continue
    infos.push(music)
    map.delete(id)
  }
  list = list.filter(mInfo => map.has(mInfo.id))
  arrPushByPosition(list, infos, Math.min(position, list.length))
  return list
}


const LOCAL_MUSIC_CACHE_LIMIT = 2000
const localMusicInfoCache = new Map<string, {
  mtimeMs: number
  size: number
  musicInfo: LX.Music.MusicInfoLocal
}>()

export const clearLocalMusicInfoCache = () => {
  localMusicInfoCache.clear()
}

export const createLocalMusicInfos = async(filePaths: string[], options?: { concurrency?: number }): Promise<LX.Music.MusicInfoLocal[]> => {
  const requested = options?.concurrency ?? 6
  const concurrency = Number.isNaN(requested) ? 6 : Math.min(8, Math.max(1, Math.floor(requested)))
  const results: Array<LX.Music.MusicInfoLocal | null> = new Array(filePaths.length).fill(null)
  let nextIndex = 0
  const worker = async() => {
    while (nextIndex < filePaths.length) {
      const index = nextIndex++
      const filePath = filePaths[index]
      const stats = await getFileStats(filePath)
      if (!stats) continue

      let entry = localMusicInfoCache.get(filePath)
      if (!entry || entry.mtimeMs !== stats.mtimeMs || entry.size !== stats.size) {
        try {
          const info = await createLocalMusicInfo(filePath)
          if (!info) continue
          entry = { mtimeMs: stats.mtimeMs, size: stats.size, musicInfo: info }
        } catch (err) {
          console.error('解析本地音乐失败', filePath, err)
          continue
        }
      }

      localMusicInfoCache.delete(filePath)
      localMusicInfoCache.set(filePath, entry)
      if (localMusicInfoCache.size > LOCAL_MUSIC_CACHE_LIMIT) localMusicInfoCache.delete(localMusicInfoCache.keys().next().value!)
      const info = entry.musicInfo
      results[index] = { ...info, meta: { ...info.meta } }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, filePaths.length) }, worker))
  return results.filter((item): item is LX.Music.MusicInfoLocal => item != null)
}

/**
 * 导出列表到txt文件
 * @param savePath 保存路径
 * @param lists 列表数据
 * @param isMerge 是否合并
 */
export const exportPlayListToText = async(savePath: string, lists: Array<LX.List.MyDefaultListInfoFull | LX.List.MyLoveListInfoFull | LX.List.UserListInfoFull>, isMerge: boolean) => {
  const iconv = (await import('iconv-lite')).default

  if (isMerge) {
    await saveStrToFile(savePath,
      iconv.encode(lists.map(l => l.list.map(m => `${m.name}  ${m.singer}  ${m.meta.albumName ?? ''}`).join('\n')).join('\n\n'), 'utf8', { addBOM: true }))
  } else {
    for await (const list of lists) {
      await saveStrToFile(joinPath(savePath, `lx_list_${filterFileName(list.name)}.txt`),
        iconv.encode(list.list.map(m => `${m.name}  ${m.singer}  ${m.meta.albumName ?? ''}`).join('\n'), 'utf8', { addBOM: true }))
    }
  }
}

/**
 * 导出列表到csv文件
 * @param savePath 保存路径
 * @param lists 列表数据
 * @param isMerge 是否合并
 * @param header 表头名称
 */
export const exportPlayListToCSV = async(savePath: string,
  lists: Array<LX.List.MyDefaultListInfoFull | LX.List.MyLoveListInfoFull | LX.List.UserListInfoFull>,
  isMerge: boolean,
  header: string) => {
  const iconv = (await import('iconv-lite')).default

  const filterStr = (str: string) => {
    if (!str) return ''
    str = str.replace(/"/g, '""')
    if (str.includes(',')) str = `"${str}"`
    return str
  }

  if (isMerge) {
    await saveStrToFile(savePath, iconv.encode(header + lists.map(l => l.list.map(m => `${filterStr(m.name)},${filterStr(m.singer)},${filterStr(m.meta.albumName ?? '')}`).join('\n')).join('\n'), 'utf8', { addBOM: true }))
  } else {
    for await (const list of lists) {
      await saveStrToFile(joinPath(savePath, `lx_list_${filterFileName(list.name)}.csv`), iconv.encode(header + list.list.map(m => `${filterStr(m.name)},${filterStr(m.singer)},${filterStr(m.meta.albumName ?? '')}`).join('\n'), 'utf8', { addBOM: true }))
    }
  }
}

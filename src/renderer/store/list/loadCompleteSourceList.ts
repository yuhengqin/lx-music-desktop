import { parseSourceTrack } from '@common/utils/backup'
import { deduplicationList } from '@renderer/utils'

interface SourcePage {
  total: number
  limit: number
  list: LX.Music.MusicInfoOnline[]
  snapshotComplete?: boolean
}

const count = (value: unknown) => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) throw new Error('invalid source list count')
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('invalid source list count')
  return result
}

/** 来源更新必须取得新鲜且完整的一次列表，缺页、重页或数量变化时保留上次数据。 */
export const loadCompleteSourceList = async(loadPage: (page: number) => Promise<SourcePage>) => {
  const first = await loadPage(1)
  const total = count(first.total)
  const limit = count(first.limit)
  if (first.snapshotComplete === false || !Array.isArray(first.list) || first.list.length > total || (total && !limit)) throw new Error('incomplete source list')

  // Array.from 会逐项校验数组空位，避免数量匹配时漏掉缺失的歌曲。
  const list = Array.from(first.list, parseSourceTrack)
  // 部分来源一次返回完整歌单，数量可能超过其分页大小。
  if (list.length === total) return deduplicationList(list)
  if (list.length !== Math.min(total, limit)) throw new Error('incomplete source list')

  const seen = new Set(list.map(music => music.id))
  for (let page = 2; page <= Math.ceil(total / limit); page++) {
    const result = await loadPage(page)
    if (result.snapshotComplete === false || count(result.total) !== total || count(result.limit) !== limit || !Array.isArray(result.list) ||
      result.list.length !== Math.min(total - (page - 1) * limit, limit)) throw new Error('incomplete source list')
    const musics = Array.from(result.list, parseSourceTrack)
    if (musics.some(music => seen.has(music.id))) throw new Error('overlapping source list pages')
    for (const music of musics) seen.add(music.id)
    list.push(...musics)
  }
  return deduplicationList(list)
}

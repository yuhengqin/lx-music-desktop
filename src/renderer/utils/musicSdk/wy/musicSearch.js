import { heartId } from '@common/utils/heartId'
import musicDetail from './musicDetail'
import { eapiRequest } from './utils/index'

const toList = (items) => {
  const songs = items.filter(song => heartId(song?.id) && typeof song.name === 'string' && song.name.trim() && song.privilege)
  const originals = new Map(songs.map(song => [song.id, song]))
  const list = musicDetail.filterList({ songs, privileges: songs.map(song => song.privilege) })
  for (const song of list) {
    const raw = originals.get(song.songmid)
    song.versionHints = raw.alia
    if (!raw.pc) song.recordingBytes = { hq: raw.h?.size, lossless: [raw.sq?.size, raw.hr?.size] }
  }
  return list
}

export default {
  limit: 30,
  total: 0,
  page: 0,
  allPage: 1,
  musicSearch(str, page, limit) {
    const searchRequest = eapiRequest('/api/search/song/list/page', {
      keyword: str,
      needCorrect: '1',
      channel: 'typing',
      offset: limit * (page - 1),
      scene: 'normal',
      total: true,
      limit,
    })
    return searchRequest.promise.then(({ body }) => body)
  },
  async cloudSearch(str, page, limit) {
    const { body } = await eapiRequest('/api/cloudsearch/pc', {
      s: str, type: 1, limit, total: true, offset: (page - 1) * limit,
    }).promise
    return body
  },
  async loadPage(str, page, limit) {
    const result = await this.musicSearch(str, page, limit)
    const resources = result?.data?.resources
    if (result?.code === 200 && Array.isArray(resources) && resources.length) {
      return { list: toList(resources.map(item => item?.baseInfo?.simpleSongData)), total: result.data.totalCount }
    }

    // 只在明确的空结果上补查一次，保持同一页偏移，不把限流等错误当作空列表。
    const empty = result?.code === 200 && (Array.isArray(resources) || (resources == null && result.data?.totalCount === 0))
    const noResults = result?.code === 400 && typeof result.message === 'string' && result.message.includes('搜索结果空')
    if (!empty && !noResults) return null
    const cloud = await this.cloudSearch(str, page, limit)
    if (cloud?.code !== 200) return null
    const { songs, songCount } = cloud.result ?? {}
    if (Array.isArray(songs)) return { list: toList(songs), total: songCount }
    return songs == null && songCount === 0 ? { list: [], total: 0 } : null
  },
  async searchForMatch(str, limit) {
    const result = await this.loadPage(str, 1, limit)
    return result && { list: result.list }
  },
  async search(str, page = 1, limit = this.limit) {
    const result = await this.loadPage(str, page, limit)
    if (!result) throw new Error('网易云歌曲搜索失败')
    const { list, total } = result
    if (!Number.isSafeInteger(total) || total < 0) throw new Error('网易云歌曲搜索缺少有效的结果总数')
    this.total = total
    this.page = page
    this.allPage = Math.ceil(total / limit)
    return { list, allPage: this.allPage, limit, total, source: 'wy' }
  },
}

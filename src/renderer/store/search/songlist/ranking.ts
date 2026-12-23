import { similar } from '@common/utils/common'
import type { ListInfoItem } from './state'

const normalize = (text: unknown) => typeof text === 'string' ? text.normalize('NFKC').toLowerCase().replace(/\s+/g, '') : ''

const relevance = (title: string, query: string) => {
  if (!title || !query) return 0
  // 完整命中关键词的长标题保留基础分，减少「许嵩歌曲精选集」这类歌单的长度劣势。
  if (title.includes(query)) return (title.startsWith(query) ? 0.82 : 0.74) + 0.18 * query.length / title.length
  return 0.6 * similar(query, title)
}

const recentPenalties = [0.10, 0.06, 0.04, 0.02]

export const rankSongLists = (results: Array<{ list: ListInfoItem[] }>, keyword: string) => {
  const query = normalize(keyword)
  const queues = results.map(({ list }) => list.map(item => {
    const match = relevance(normalize(item.name), query)
    // 热度按数量级增长，达到一亿后封顶。缺少播放数据时只计算相关性。
    const heat = item.playCount == null ? 0 : Math.min(1, Math.log10(1 + item.playCount) / 8)
    return { item, score: 0.65 * match + 0.35 * heat }
  }).sort((a, b) => b.score - a.score))

  // 同一来源的扣分相同，只需比较各平台的队首。分差够大时仍允许同平台连续出现。
  const ranked: ListInfoItem[] = []
  while (true) {
    let bestScore = -Infinity
    let bestQueue
    for (const queue of queues) {
      if (!queue.length) continue
      const { item, score } = queue[0]
      let adjusted = score
      for (const [index, penalty] of recentPenalties.entries()) {
        if (ranked.at(-1 - index)?.source === item.source) adjusted -= penalty
      }
      if (adjusted > bestScore) {
        bestScore = adjusted
        bestQueue = queue
      }
    }
    if (!bestQueue) return ranked
    ranked.push(bestQueue.shift()!.item)
  }
}

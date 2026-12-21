import { reactive, markRaw } from '@common/utils/vueTools'
import music from '@renderer/utils/musicSdk'

export type Source = LX.OnlineSource | 'all'

interface SourceLists extends Partial<Record<LX.OnlineSource, string[]>> {
  'all': string[]
}

export const sources: Source[] = markRaw([])

export const sourceList: SourceLists = markRaw({
  all: reactive<string[]>([]),
})


for (const source of music.sources) {
  if (!music[source.id as LX.OnlineSource]?.hotSearch) continue
  sources.push(source.id as LX.OnlineSource)
  sourceList[source.id as LX.OnlineSource] = reactive<string[]>([])
}
sources.push('all')


const pending = new Map<LX.OnlineSource, Promise<string[]>>()

const getSourceList = async(source: LX.OnlineSource): Promise<string[]> => {
  const cached = sourceList[source]
  if (cached?.length) return cached
  const loading = pending.get(source)
  if (loading) return loading
  const provider = music[source]?.hotSearch
  if (!provider) return []

  const request = provider.getList().then(({ list }) => {
    if (!Array.isArray(list)) throw new Error('热搜列表格式错误')
    // 各平台返回的榜单长度不同。首次聚合与缓存命中使用相同范围，每个平台每个词只计一次。
    const words = new Set<string>()
    for (const word of list) {
      if (typeof word === 'string' && word.trim()) words.add(word.trim())
      if (words.size === 20) break
    }
    return sourceList[source] = [...words]
  })
  pending.set(source, request)
  try {
    return await request
  } finally {
    pending.delete(source)
  }
}

export const getList = async(source: Source): Promise<string[]> => {
  if (source !== 'all') return getSourceList(source)

  const lists = await Promise.all(sources.filter(id => id !== 'all').map(async id => {
    try {
      return await getSourceList(id)
    } catch (error) {
      console.warn('热门搜索加载失败', id, error)
      return []
    }
  }))
  const ranks = new Map<string, { count: number, best: number }>()
  for (const list of lists) {
    list.forEach((word, index) => {
      const rank = ranks.get(word)
      if (rank) {
        rank.count++
        rank.best = Math.min(rank.best, index)
      } else ranks.set(word, { count: 1, best: index })
    })
  }
  // 先比较上榜平台数，再按最佳名次排序。只有一个平台可用时保留原始顺序。
  return sourceList.all = Array.from(ranks)
    .sort(([, a], [, b]) => b.count - a.count || a.best - b.best)
    .slice(0, sources.length * 10)
    .map(([word]) => word)
}

export const clearList = (source: Source) => {
  sourceList[source] = []
}

// 搜索候选分组的纯逻辑，便于在不挂载视图的情况下验证分组与过滤规则。

export type SearchCandidateKind = 'previous' | 'history' | 'hot' | 'tip'

export interface SearchCandidate {
  kind: SearchCandidateKind
  text: string
  historyIndex?: number
  meta?: string
}

export type SearchCandidateGroupKey = 'previous' | 'history' | 'hot' | 'tips'

export interface SearchCandidateGroup {
  key: SearchCandidateGroupKey
  items: SearchCandidate[]
}

export interface SearchCandidateOptions {
  inSearch: boolean
  /** null 表示分组视图；数组表示当前输入的联想结果。 */
  suggestions: string[] | null
  previousText: string
  history: readonly string[]
  hot: readonly string[]
  showHistory: boolean
  showHot: boolean
}

export const buildSearchCandidateGroups = (options: SearchCandidateOptions): SearchCandidateGroup[] => {
  if (options.suggestions != null) {
    if (!options.suggestions.length) return []
    return [{
      key: 'tips',
      items: options.suggestions.map(text => ({ kind: 'tip' as const, text })),
    }]
  }

  const groups: SearchCandidateGroup[] = []
  const previousText = options.inSearch ? '' : options.previousText

  if (previousText) {
    groups.push({
      key: 'previous',
      items: [{ kind: 'previous', text: previousText }],
    })
  }

  if (options.showHistory && options.history.length) {
    const items: SearchCandidate[] = []
    for (let index = 0; index < options.history.length; index++) {
      const text = options.history[index]
      // 已显示为「上次搜索」的词不重复进入历史组，清空历史时仍会清掉真实记录。
      if (previousText && text === previousText) continue
      items.push({ kind: 'history', text, historyIndex: index })
    }
    if (items.length) groups.push({ key: 'history', items })
  }

  if (options.showHot && options.hot.length) {
    const seen = new Set<string>()
    const items: SearchCandidate[] = []
    for (const word of options.hot) {
      const text = word.trim()
      if (!text || seen.has(text)) continue
      seen.add(text)
      items.push({ kind: 'hot', text })
      if (items.length === 5) break
    }
    if (items.length) groups.push({ key: 'hot', items })
  }

  return groups
}

export interface SearchQuerySummary {
  text: string
  source: string | null
  type: 'music' | 'songlist'
  page: number
}

export const readSearchQuerySummary = (query: Record<string, unknown> | undefined): SearchQuerySummary => {
  const text = typeof query?.text === 'string' ? query.text : ''
  const source = typeof query?.source === 'string' && query.source ? query.source : null
  const type = query?.type === 'songlist' ? 'songlist' : 'music'
  const pageValue = Number.parseInt(String(query?.page ?? ''))
  const page = Number.isFinite(pageValue) && pageValue > 0 ? pageValue : 1
  return { text, source, type, page }
}

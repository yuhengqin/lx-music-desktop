import { indexSearchItem, isSubsequence, type createPlaylistSearch, type CachedSearchItem, type SearchListMusicField } from '@common/utils/playlistSearch'

// 按 512 首拼接原文和小写文本，用偏移量恢复边界，避免每首长期保留多份字符串和对象。
// 原文供模糊匹配评分使用，大小写转换后的长度可能不同。
export const blockSize = 512

export class SearchBlock {
  readonly ids: string[] = []
  readonly bytes: number
  private readonly ends: Uint32Array
  private readonly original: string
  private readonly lower: string
  private readonly exceptions = new Map<number, string>()

  constructor(rows: Array<CachedSearchItem | SearchListMusicField>) {
    const original = []
    const lower = []
    let rawEnd = 0
    let lowerEnd = 0
    this.ends = new Uint32Array(rows.length * 4)
    let bytes = 256 + this.ends.byteLength
    for (const [i, row] of rows.entries()) {
      const item = 'combined' in row ? row : indexSearchItem(row, i)
      this.ids.push(item.id)
      original.push(item.combined)
      lower.push(item.combinedLower)
      const pos = i * 4
      this.ends[pos] = rawEnd += item.combined.length
      this.ends[pos + 1] = item.nameEnd
      this.ends[pos + 2] = item.singerEnd
      this.ends[pos + 3] = lowerEnd += item.combinedLower.length
      bytes += 32 + item.id.length * 2
      // 例如希腊字母 Σ，逐字段小写与整体小写可能不同。
      if (item.fieldsLower !== item.combinedLower) {
        this.exceptions.set(i, item.fieldsLower)
        bytes += 64 + item.fieldsLower.length * 2
      }
    }
    this.original = original.join('')
    const folded = lower.join('')
    this.lower = folded === this.original ? this.original : folded
    this.bytes = bytes + 2 * (rawEnd + (this.lower === this.original ? 0 : lowerEnd))
  }

  search(offset: number, query: ReturnType<typeof createPlaylistSearch>) {
    // 连续匹配和模糊匹配都要求是当前行的子序列。先在块内筛选，未命中行无需创建对象或切片。
    // 当逐字段小写与整行不同时，直接交给原始字段匹配逻辑。
    let start = 0
    for (let i = 0; i < this.ids.length; i++) {
      const end = this.ends[i * 4 + 3]
      if (this.exceptions.has(i) || isSubsequence(query.textLower, this.lower, start, end)) query.add(this.at(offset + i, i))
      start = end
    }
  }

  // 置顶或删除后首块可以不满，原歌单下标与块内位置必须分开传递。
  at(index: number, i: number): CachedSearchItem {
    const pos = i * 4
    const combinedLower = this.lower.slice(pos ? this.ends[pos - 1] : 0, this.ends[pos + 3])
    return {
      id: this.ids[i],
      index,
      combined: this.original.slice(pos ? this.ends[pos - 4] : 0, this.ends[pos]),
      nameEnd: this.ends[pos + 1],
      singerEnd: this.ends[pos + 2],
      combinedLower,
      fieldsLower: this.exceptions.get(i) ?? combinedLower,
    }
  }
}

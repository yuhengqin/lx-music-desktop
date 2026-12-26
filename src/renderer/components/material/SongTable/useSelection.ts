import { shallowRef, watch } from '@common/utils/vueTools'
import { isMac } from '@common/utils'
import type { Song, SongPages } from './types'

// 一个有向区间加少量例外，保留反向 Shift 和 Ctrl 逐项点击的顺序。
// 必须绑定到同一份分页源，淘汰某一页不影响锚点，换版时整份选择失效。
export class PageSelection {
  readonly included = new Map<number, string>()
  readonly excluded = new Map<number, string>()

  constructor(readonly pages: SongPages, readonly start = -1, readonly end = -1) {}

  get size() {
    return (this.start < 0 ? 0 : Math.abs(this.end - this.start) + 1) + this.included.size - this.excluded.size
  }

  private inRange(index: number) {
    return this.start >= 0 && index >= Math.min(this.start, this.end) && index <= Math.max(this.start, this.end)
  }

  has(index: number) {
    return this.inRange(index) ? !this.excluded.has(index) : this.included.has(index)
  }

  toggle(index: number, id: string) {
    const changes = this.inRange(index) ? this.excluded : this.included
    if (!changes.delete(index)) changes.set(index, id)
  }

  * [Symbol.iterator]() {
    if (this.start >= 0) {
      const step = this.start <= this.end ? 1 : -1
      for (let i = this.start; i !== this.end + step; i += step) {
        if (!this.excluded.has(i)) yield i
      }
    }
    yield * this.included.keys()
  }

  async resolve() {
    if (this.start < 0) return [...this.included.values()]
    const ids = await this.pages.ids()
    for (const changes of [this.included, this.excluded]) {
      for (const [index, id] of changes) {
        if (ids[index] !== id) throw new Error('PLAYLIST_STALE')
      }
    }
    return Array.from(this, index => ids[index])
  }
}

export type Selection = Set<number> | PageSelection

export default function useSelection(props: { list: Song[], pages?: SongPages, rowKey: (song: Song) => string, searchResult?: boolean, queryToken?: number }) {
  // 按行记录顺序，换源后仍从最新的列表读取歌曲。重新查询、换页时清空。
  const selected = shallowRef<Selection>(new Set())
  let anchor = -1
  const clear = () => {
    selected.value = new Set()
    anchor = -1
  }
  watch(() => props.pages, clear, { flush: 'sync' })
  watch(() => props.queryToken, (next, previous) => {
    if (next == null || next === previous) return
    clear()
  })
  watch(() => props.list, (next, previous) => {
    if (props.pages != null || !selected.value.size) return
    if (props.searchResult && props.queryToken != null) {
      const nextIndex = new Map(next.map((song, i) => [props.rowKey(song), i]))
      const remapped = new Set<number>()
      for (const index of selected.value) {
        const song = previous[index]
        if (!song) continue
        const mapped = nextIndex.get(props.rowKey(song))
        if (mapped != null) remapped.add(mapped)
      }
      selected.value = remapped
      // 组代表会随慢源补齐而变化，用旧行成员查找它现在所属的组。
      const oldAnchor = previous[anchor]
      const mapped = oldAnchor && nextIndex.get(props.rowKey(oldAnchor))
      anchor = mapped ?? remapped.values().next().value ?? -1
      return
    }
    if (!props.searchResult || next.length !== previous.length || next.some((song, i) => props.rowKey(song) !== props.rowKey(previous[i]))) clear()
  })

  const select = (event: MouseEvent, index: number) => {
    const pages = props.pages
    const song = pages ? pages.get(index) : props.list[index]
    if (!song || (pages && !pages.active)) return
    if (event.shiftKey) {
      if (!selected.value.size || (pages ? anchor < 0 : !props.list[anchor])) {
        anchor = index
      } else if (anchor === index) {
        clear()
        return
      }
      if (pages) {
        selected.value = new PageSelection(pages, anchor, index)
        return
      }
      const step = anchor > index ? -1 : 1
      selected.value = new Set(Array.from({ length: Math.abs(index - anchor) + 1 }, (_, i) => anchor + i * step))
    } else if (isMac ? event.metaKey : event.ctrlKey) {
      if (pages) {
        const prev = selected.value
        const next = prev instanceof PageSelection ? new PageSelection(pages, prev.start, prev.end) : new PageSelection(pages)
        if (prev instanceof PageSelection) {
          for (const [i, id] of prev.included) next.included.set(i, id)
          for (const [i, id] of prev.excluded) next.excluded.set(i, id)
        }
        next.toggle(index, song.id)
        anchor = index
        selected.value = next
        return
      }
      const next = new Set(selected.value)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      anchor = index
      selected.value = next
    } else if (selected.value.size) clear()
  }

  const selectAll = (event: KeyboardEvent) => {
    if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (event.repeat) return
    if (props.pages && !props.pages.total) return
    selected.value = props.pages ? new PageSelection(props.pages, 0, props.pages.total - 1) : new Set(props.list.keys())
    anchor = 0
  }
  return { selected, clear, select, selectAll }
}

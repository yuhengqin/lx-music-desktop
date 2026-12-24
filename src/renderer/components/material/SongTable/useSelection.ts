import { shallowRef, watch } from '@common/utils/vueTools'
import { isMac } from '@common/utils'
import type { Song } from './types'

export default function useSelection(props: { list: Song[], rowKey: (song: Song) => string, searchResult?: boolean, queryToken?: number }) {
  // 按行记录顺序，换源后仍从最新的列表读取歌曲。重新查询、换页时清空。
  const selected = shallowRef(new Set<number>())
  let anchor = -1
  let anchorKey: string | null = null
  const clear = () => {
    selected.value = new Set()
    anchor = -1
    anchorKey = null
  }
  watch(() => props.queryToken, (next, previous) => {
    if (next == null || next === previous) return
    clear()
  })
  watch(() => props.list, (next, previous) => {
    if (!selected.value.size) return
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
      anchor = anchorKey != null ? (nextIndex.get(anchorKey) ?? -1) : -1
      if (!remapped.size) anchorKey = null
      return
    }
    if (!props.searchResult || next.length !== previous.length || next.some((song, i) => props.rowKey(song) !== props.rowKey(previous[i]))) clear()
  })

  const select = (event: MouseEvent, index: number) => {
    if (event.shiftKey) {
      if (!selected.value.size) {
        anchor = index
        anchorKey = props.list[index] ? props.rowKey(props.list[index]) : null
      } else if (anchor === index) {
        clear()
        return
      }
      const step = anchor > index ? -1 : 1
      selected.value = new Set(Array.from({ length: Math.abs(index - anchor) + 1 }, (_, i) => anchor + i * step))
    } else if (isMac ? event.metaKey : event.ctrlKey) {
      const next = new Set(selected.value)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      anchor = index
      anchorKey = props.list[index] ? props.rowKey(props.list[index]) : null
      selected.value = next
    } else if (selected.value.size) clear()
  }

  const selectAll = (event: KeyboardEvent) => {
    if (!(isMac ? event.metaKey : event.ctrlKey) || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (event.repeat) return
    selected.value = new Set(props.list.keys())
    anchor = 0
  }
  return { selected, clear, select, selectAll }
}

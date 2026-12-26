import { similar } from './common'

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

export const indexSearchItem = ({ id, name, singer, albumName }: SearchListMusicField, index: number): CachedSearchItem => {
  const combined = name + singer + albumName
  // 只保留一份小写文本和两个字段边界。大小写转换可能改变长度，或像希腊字母 Σ 那样依赖上下文。
  const nameLower = name.toLowerCase()
  const singerLower = singer.toLowerCase()
  const fieldsLower = nameLower + singerLower + albumName.toLowerCase()
  const combinedLower = combined.toLowerCase()
  return {
    id,
    index,
    nameEnd: nameLower.length,
    singerEnd: nameLower.length + singerLower.length,
    fieldsLower: fieldsLower === combinedLower ? combinedLower : fieldsLower,
    combined,
    combinedLower,
  }
}

export interface CachedSearchItem extends SearchListMusicMatch {
  nameEnd: number
  singerEnd: number
  fieldsLower: string
  combined: string
  combinedLower: string
}

export const isSubsequence = (needleLower: string, haystackLower: string, start = 0, end = haystackLower.length): boolean => {
  let matched = 0
  for (let i = start; i < end && matched < needleLower.length; i++) {
    if (haystackLower.charCodeAt(i) === needleLower.charCodeAt(matched)) matched++
  }
  return matched === needleLower.length
}

export const createPlaylistSearch = (text: string) => {
  const textLower = text.toLowerCase()
  // 结果只传递 ID 和原位置，常见短词命中整单时也不把字段切片留到排序完成。
  const names: SearchListMusicMatch[] = []
  const singers: SearchListMusicMatch[] = []
  const albums: SearchListMusicMatch[] = []
  const fuzzy: Array<{ item: SearchListMusicMatch, score: number }> = []
  const add = (item: CachedSearchItem) => {
    const { id, index, fieldsLower, nameEnd, singerEnd } = item
    let match = fieldsLower.indexOf(textLower)
    if (match >= 0 && match + textLower.length <= nameEnd) return names.push({ id, index })
    if (match >= 0 && match < nameEnd) match = fieldsLower.indexOf(textLower, nameEnd)
    if (match >= 0 && match + textLower.length <= singerEnd) return singers.push({ id, index })
    if (match >= 0 && (match >= singerEnd || fieldsLower.includes(textLower, singerEnd))) return albums.push({ id, index })
    if (isSubsequence(textLower, item.combinedLower)) {
      fuzzy.push({ item: { id, index }, score: similar(text, item.combined) })
    }
  }
  const results = () => {
    fuzzy.sort((a, b) => b.score - a.score)
    return names.concat(singers, albums, fuzzy.map(match => match.item))
  }
  return { textLower, add, results }
}

export const searchItems = (items: CachedSearchItem[], text: string) => {
  const search = createPlaylistSearch(text)
  for (const item of items) search.add(item)
  return search.results()
}

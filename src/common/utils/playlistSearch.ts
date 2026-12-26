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

export const indexSearchItem = ({ id, name, singer, albumName }: SearchListMusicField, index: number, previous?: CachedSearchItem): CachedSearchItem => {
  const combined = name + singer + albumName
  // 顺序变化时按 ID 复用标准化结果。字段边界不同的拼接同文仍需重建。
  if (previous?.id === id && previous.combined === combined && previous.nameLength === name.length && previous.singerLength === singer.length) {
    return previous.index === index ? previous : { ...previous, index }
  }
  // 只保留一份小写文本和两个字段边界。大小写转换可能改变长度，或像希腊字母 Σ 那样依赖上下文。
  const nameLower = name.toLowerCase()
  const singerLower = singer.toLowerCase()
  const fieldsLower = nameLower + singerLower + albumName.toLowerCase()
  const combinedLower = combined.toLowerCase()
  return {
    id,
    nameLength: name.length,
    singerLength: singer.length,
    index,
    nameEnd: nameLower.length,
    singerEnd: nameLower.length + singerLower.length,
    fieldsLower: fieldsLower === combinedLower ? combinedLower : fieldsLower,
    combined,
    combinedLower,
  }
}

export interface CachedSearchItem extends SearchListMusicMatch {
  nameLength: number
  singerLength: number
  nameEnd: number
  singerEnd: number
  fieldsLower: string
  combined: string
  combinedLower: string
}

const isSubsequence = (needleLower: string, haystackLower: string): boolean => {
  let matched = 0
  for (let i = 0; i < haystackLower.length && matched < needleLower.length; i++) {
    if (haystackLower[i] === needleLower[matched]) matched++
  }
  return matched === needleLower.length
}

export const createPlaylistSearch = (text: string) => {
  const textLower = text.toLowerCase()
  const names: CachedSearchItem[] = []
  const singers: CachedSearchItem[] = []
  const albums: CachedSearchItem[] = []
  const fuzzy: Array<{ item: CachedSearchItem, score: number }> = []
  const add = (item: CachedSearchItem) => {
    const { fieldsLower, nameEnd, singerEnd } = item
    let match = fieldsLower.indexOf(textLower)
    if (match >= 0 && match + textLower.length <= nameEnd) return names.push(item)
    if (match >= 0 && match < nameEnd) match = fieldsLower.indexOf(textLower, nameEnd)
    if (match >= 0 && match + textLower.length <= singerEnd) return singers.push(item)
    if (match >= 0 && (match >= singerEnd || fieldsLower.includes(textLower, singerEnd))) return albums.push(item)
    if (isSubsequence(textLower, item.combinedLower)) {
      fuzzy.push({ item, score: similar(text, item.combined) })
    }
  }
  const results = () => {
    fuzzy.sort((a, b) => b.score - a.score)
    return names.concat(singers, albums, fuzzy.map(match => match.item))
  }
  return { add, results }
}

export const searchItems = (items: CachedSearchItem[], text: string) => {
  const search = createPlaylistSearch(text)
  for (const item of items) search.add(item)
  return search.results()
}

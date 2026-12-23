import { createHash } from 'node:crypto'
import { heartId } from '@common/utils/heartId'
import { markRaw } from '@common/utils/vueTools'

type Song = LX.Music.MusicInfoOnline
interface Entry {
  key: string
  expires: number
  song: Song
  versionHints: string[]
}

const lifetime = 7 * 24 * 60 * 60_000

// 只存公开搜索得到的对应关系，不存红心状态或账号。分成 256 组，每次至多读写四条记录。
export const mappingKey = (song: Song, release: string, seconds: number, credits: ReadonlyMap<string, string>) =>
  createHash('sha256').update(JSON.stringify([
    song.source, song.id, song.meta.songId, song.meta.albumId,
    song.source === 'mg' ? song.meta.copyrightId : song.source === 'kg' ? song.meta.albumAudioId : undefined,
    release, seconds, [...credits].sort(([a], [b]) => a.localeCompare(b)),
  ])).digest('hex')
const bucket = (key: string) => 'lx.likeMatch.v1.' + key.slice(0, 2)

const read = (key: string): Entry[] => {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(bucket(key))
    if (!raw) return []
    const entries: Entry[] = JSON.parse(raw)
    const now = Date.now()
    if (!Array.isArray(entries)) return []
    return entries.slice(-4).filter(entry =>
      typeof entry?.key === 'string' && Number.isSafeInteger(entry.expires) &&
      entry.expires > now && entry.expires <= now + lifetime)
  } catch {
    console.warn('无法读取跨平台歌曲匹配缓存，将重新匹配')
  }
  return []
}

export const loadMapping = (key: string) => {
  const entry = read(key).find(item => item.key === key)
  if (!entry) return
  const { song, versionHints } = entry
  if (song?.source !== 'wy' || !heartId(song.meta?.songId) || song.id !== 'wy_' + song.meta.songId ||
      typeof song.interval !== 'string' || typeof song.name !== 'string' || typeof song.singer !== 'string' ||
      typeof song.meta.albumName !== 'string' || !Array.isArray(song.meta.qualitys) || !song.meta._qualitys ||
      !Array.isArray(versionHints) || !versionHints.every(value => typeof value === 'string')) return
  return { song: markRaw(song), versionHints }
}

export const saveMapping = (key: string, song?: Song, versionHints: string[] = []) => {
  if (typeof window === 'undefined') return
  const entries = read(key)
  const next = entries.filter(item => item.key !== key)
  if (song) next.push({ key, expires: Date.now() + lifetime, song, versionHints })
  else if (next.length === entries.length) return
  try {
    window.localStorage.setItem(bucket(key), JSON.stringify(next.slice(-4)))
  } catch {
    console.warn('无法保存跨平台歌曲匹配缓存，本次匹配仍然有效')
  }
}

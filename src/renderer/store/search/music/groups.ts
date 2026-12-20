import { QUALITYS } from '@common/constants'
import { heartId } from '@common/utils/heartId'
import { versionChars } from '@renderer/utils/musicSdk/versionChars'

type Song = LX.Music.MusicInfoOnline
interface Candidate { song: Song, seconds: number, index: number }

// 保留括号、数字和词间隔。不能像换源搜索那样去掉歌名中的版本说明。
const normalize = (value: unknown) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  : ''
const unknown = /^(?:未知(?:歌手|艺术家|专辑|歌曲)?|群星|默认专辑|单曲|佚名|various artists|unknown(?: artist| album)?|n\/a|null|undefined|暂无专辑|无专辑|空|-+)$/u
const versionWords = [
  ...versionChars, 'remaster', 'remastered', 'edit', 'ver', 'version', 'explicit', 'clean', 'mono', 'stereo',
  '重制', '重录', '复刻', '原唱', '清唱', '粤语', '国语', '剪辑', '翻录', '录音室', '版',
]
const version = new RegExp(versionWords.map(word => /^[a-z]/.test(word) ? `\\b${word}\\b` : word).join('|'), 'u')

const identity = (song: Song) => {
  const title = normalize(song.name)
  const album = normalize(song.meta.albumName)
  const artists = normalize(song.singer).split('、').map(name => name.trim()).sort()
  if ([title, album, ...artists].some(field => !field || unknown.test(field))) return
  const id = String(song.meta.songId).trim()
  if (!id || id === '0' || unknown.test(id) || (song.source === 'wy' && !heartId(song.meta.songId))) return
  if (version.test(title) || version.test(album)) return
  return JSON.stringify([title, artists, album])
}

// 部分平台把版本写在副标题或别名里，这些字段不会进入歌单里的 MusicInfo。
export const hasVersionHint = (hints?: unknown[], edition?: string) =>
  !!normalize(edition) || (Array.isArray(hints) && hints.some(hint => version.test(normalize(hint))))

export const groupSongs = (songs: LX.Music.MusicInfo[], excluded: ReadonlySet<string> = new Set()) => {
  const buckets = new Map<string, Candidate[]>()
  songs.forEach((song, index) => {
    if (song.source === 'local' || excluded.has(song.id)) return
    const match = /^(\d+):([0-5]\d)$/.exec(song.interval ?? '')
    if (!match) return
    const seconds = Number(match[1]) * 60 + Number(match[2])
    const key = identity(song)
    if (!key || !Number.isSafeInteger(seconds) || seconds <= 0) return
    const bucket = buckets.get(key) ?? []
    bucket.push({ song, seconds, index })
    buckets.set(key, bucket)
  })

  const groups = new Map<string, Song[]>()
  const folded = new Set<Song>()
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.seconds - b.seconds)
    for (let start = 0, end = 1; end <= bucket.length; end++) {
      if (end < bucket.length && bucket[end].seconds - bucket[end - 1].seconds <= 2) continue
      const cluster = bucket.slice(start, end)
      start = end
      // 301、303、305 秒有两种配对方式。同源多条也无法确定对应关系，整段保留。
      if (cluster.length < 2 || cluster.at(-1)!.seconds - cluster[0].seconds > 2) continue
      const members = cluster.sort((a, b) => a.index - b.index).map(item => item.song)
      if (new Set(members.map(song => song.source)).size !== members.length) continue
      groups.set(members[0].id, members)
      for (const song of members.slice(1)) folded.add(song)
    }
  }
  return { groups, list: songs.filter(song => song.source === 'local' || !folded.has(song)) }
}

export const resolveGroup = (songs: Song[], supported: LX.QualityList, preferred: LX.Quality, choice?: string) => {
  const options = songs.map(song => {
    const qualities = QUALITYS.filter(q => song.meta._qualitys[q] && supported[song.source]?.includes(q))
    const quality = qualities.find(q => QUALITYS.indexOf(q) >= QUALITYS.indexOf(preferred)) ?? qualities.at(-1)
    return { song, qualities, quality }
  })
  const rank = (item: typeof options[number]) => item.qualities.length ? QUALITYS.indexOf(item.qualities[0]) : QUALITYS.length
  options.sort((a, b) => rank(a) - rank(b) || Number(b.song.source === 'wy') - Number(a.song.source === 'wy'))
  const choices = options.flatMap(({ song, qualities }) =>
    (qualities.length ? qualities : [undefined]).map(quality => ({ song, quality, key: song.source + ':' + (quality ?? '') })))
  const manual = choices.find(option => option.key === choice)
  const selected = manual ?? options[0]
  const playback = [selected, ...options.filter(option => option.song !== selected.song)]
    .map(({ song, quality }) => ({ song, quality }))
  return {
    id: songs[0].id,
    netease: songs.find(song => song.source === 'wy'),
    count: songs.length,
    choices,
    automatic: options[0],
    choice: manual?.key ?? '',
    selected,
    playback,
  }
}

export type SourceGroup = ReturnType<typeof resolveGroup>

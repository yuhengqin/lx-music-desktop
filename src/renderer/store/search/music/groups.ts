import { QUALITYS } from '@common/constants'
import { heartId } from '@common/utils/heartId'
import { versionChars } from '@renderer/utils/musicSdk/versionChars'

type Song = LX.Music.MusicInfoOnline
export interface VersionInfo {
  versionHints?: unknown[]
  edition?: string
}
interface Candidate {
  song: Song
  seconds: number
  index: number
  film?: string
  special: boolean
}

// 保留完整的版本、年份、专场等限定词，只统一括号前空格、全半角和引号。
const normalize = (value: unknown) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/ \(/g, '(').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  : ''
const unknown = /^(?:未知(?:歌手|艺术家|专辑|歌曲)?|群星|默认专辑|单曲(?:发行)?|佚名|various artists|unknown(?: artist| album)?|n\/a|null|undefined|暂无专辑|无专辑|空|-+)$/u
const versionWords = [
  ...versionChars, 'remaster', 'remastered', 'edit', 'ver', 'version', 'explicit', 'clean', 'mono', 'stereo',
  '重制', '重录', '复刻', '原唱', '清唱', '粤语', '国语', '剪辑', '翻录', '录音室', '版',
]
const version = new RegExp(versionWords.map(word => /^[a-z]/.test(word) ? `\\b${word}\\b` : word).join('|'), 'u')

// 只转换明确的节目期数，不猜测「第二季」对应哪一年。
const normalizeAlbum = (value: string) => normalize(value).replace(/・/g, '·').replace(/\s*第\s*(\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])\s*期/g, (_, number: string) => {
  const digits = '零一二三四五六七八九'
  if (/^\d+$/.test(number)) return '第' + number + '期'
  const [tens, units] = number.split('十')
  const n = units == null ? digits.indexOf(tens) : (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0)
  return '第' + n + '期'
})

const liveLabel = /^(?:live|现场)(?:版)?$/
const liveEvent = /\blive\b|现场|演唱会|巡演|音乐会|音乐节|专场/
const namedEvent = /.+第\d+期|.+专场|.+巡(?:回)?演.+站|\d{4}.*(?:演唱会|现场|音乐节|音乐会|巡演)/

// 同场演出的宣传语有时放在专辑名前，有时嵌在演出名里。其他场次信息必须逐一吻合。
const sameEventAlias = (hint: string, album: string) => {
  if (!liveEvent.test(album) || !namedEvent.test(album)) return false
  const [, slogan, event] = /^"([^"]+)"(.+)$/.exec(album) ?? []
  return hint.split('|').every(name => {
    const alias = /^《([^》]+)》$/.exec(name)?.[1]
    return alias === album || (slogan && alias?.replace(slogan, '') === event)
  })
}

const identity = (song: Song, info?: VersionInfo) => {
  const name = normalize(song.name)
  let title = name.replace(/\((?:live|现场)(?:版)?\)$/, '(live)')
  const album = normalizeAlbum(song.meta.albumName)
  const artists = normalize(song.singer).split('、').map(name => name.trim()).sort()
  if ([title, album, ...artists].some(field => !field || unknown.test(field))) return
  const id = String(song.meta.songId).trim()
  if (!id || id === '0' || unknown.test(id) || (song.source === 'wy' && !heartId(song.meta.songId))) return

  // 已显示的版本留在完整标题中。副标题里的额外限定词也必须相符。
  const labels = new Set<string>()
  let film: string | undefined
  let special = false
  const hints = Array.isArray(info?.versionHints) ? info.versionHints : []
  for (const field of [...hints, info?.edition]) {
    const raw = normalize(field)
    if (!raw || raw === name || raw === album || /^原唱\s*:/.test(raw)) continue
    const hint = raw.replace(/^\(([^()]+)\)$/, '$1')
    const movie = /^《([^》]+)》电影(特别版)?$/.exec(hint)
    if (movie) {
      if (film && film !== movie[1]) return
      film = movie[1]
      special ||= !!movie[2]
      continue
    }
    if (liveLabel.test(hint)) {
      if (!title.endsWith('(live)')) title += '(live)'
      continue
    }
    if (field !== info?.edition && !version.test(hint)) continue
    if (title.includes('(' + hint + ')') || album.includes('(' + hint + ')') || sameEventAlias(hint, album)) continue
    labels.add(hint)
  }
  // 仅标注 Remix、重制等通用字样时无法判断混音师或母带批次。
  const ambiguous = /(?:^|\()(?:remix|mix|dj|混音|重制|remaster(?:ed)?)(?:版)?\)?$/
  if (ambiguous.test(title) || [...labels].some(label => ambiguous.test(label))) return
  // 不能只凭 Live 字样区分不同演出，至少需要节目期数或具体场次。
  if (liveEvent.test(title) || liveEvent.test(album) || [...labels].some(label => liveEvent.test(label))) {
    if (!namedEvent.test(album) && !namedEvent.test(title)) return
  }
  return { key: JSON.stringify([title, artists, album, [...labels].sort()]), film, special }
}

const sizeMiB = (song: Song, quality: LX.Quality) => {
  const match = /^(\d+(?:\.\d+)?)\s*mi?b$/i.exec(song.meta._qualitys[quality]?.size ?? '')
  return match ? Number(match[1]) : null
}

// 电影名相同也可能有多个剪辑。仅在秒数和两档文件大小都能佐证时补全省略的「特别版」。
const matchesSpecial = (a: Candidate, b: Candidate) => a.film && a.film === b.film && a.seconds === b.seconds &&
  (['320k', 'flac'] as const).every(q => {
    const value = sizeMiB(a.song, q)
    return value != null && value > 0 && value === sizeMiB(b.song, q)
  })

const compatible = (cluster: Candidate[]) =>
  new Set(cluster.map(item => item.song.source)).size === cluster.length &&
  new Set(cluster.map(item => item.film).filter(Boolean)).size <= 1

const albumToleranceSeconds = 10
const strictToleranceSeconds = 2

// 按时长升序分段，再核对整段跨度。放宽后有歧义时，用原来的 2 秒规则保留可靠的小组。
const durationClusters = (sorted: Candidate[], tolerance: number): Candidate[][] => {
  const clusters: Candidate[][] = []
  for (let start = 0, end = 1; end <= sorted.length; end++) {
    if (end < sorted.length && sorted[end].seconds - sorted[end - 1].seconds <= tolerance) continue
    const cluster = sorted.slice(start, end)
    start = end
    if (cluster.at(-1)!.seconds - cluster[0].seconds <= tolerance && compatible(cluster)) clusters.push(cluster)
    else if (tolerance > strictToleranceSeconds) clusters.push(...durationClusters(cluster, strictToleranceSeconds))
  }
  return clusters
}

export const groupSongs = (songs: LX.Music.MusicInfo[], versions: ReadonlyMap<string, VersionInfo | null> = new Map()) => {
  const buckets = new Map<string, Candidate[]>()
  songs.forEach((song, index) => {
    if (song.source === 'local') return
    const match = /^(\d+):([0-5]\d)$/.exec(song.interval ?? '')
    if (!match) return
    const seconds = Number(match[1]) * 60 + Number(match[2])
    const info = versions.get(song.id)
    if (info === null) return
    const recording = identity(song, info)
    if (!recording || !Number.isSafeInteger(seconds) || seconds <= 0) return
    const { key, film, special } = recording
    const bucket = buckets.get(key) ?? []
    bucket.push({ song, seconds, index, film, special })
    buckets.set(key, bucket)
  })

  const groups = new Map<string, Song[]>()
  const folded = new Set<Song>()
  const fold = (bucket: Candidate[]) => {
    bucket.sort((a, b) => a.seconds - b.seconds)
    for (const cluster of durationClusters(bucket, albumToleranceSeconds)) {
      if (cluster.length < 2) continue
      const members = cluster.sort((a, b) => a.index - b.index).map(item => item.song)
      groups.set(members[0].id, members)
      for (const song of members.slice(1)) folded.add(song)
    }
  }
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue
    const specials = bucket.filter(item => item.special)
    if (!specials.length) {
      fold(bucket)
      continue
    }
    const editions = new Map<string, Candidate[]>()
    for (const item of bucket) {
      const film = item.film && (item.special || specials.some(other => matchesSpecial(item, other))) ? item.film : ''
      const edition = editions.get(film) ?? []
      edition.push(item)
      editions.set(film, edition)
    }
    for (const edition of editions.values()) fold(edition)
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

// 组外红心关联单独判断时长，仍须核对同一张专辑、完整署名和版本。
export const sameReleaseKey = (song: Song, info?: VersionInfo) => {
  const album = normalizeAlbum(song.meta.albumName)
  if (!album || unknown.test(album)) return
  const recording = identity(song, info)
  if (!recording) return
  const title = normalize(song.name)
  const hints = Array.isArray(info?.versionHints) ? info.versionHints : []
  if ([title, album, ...hints, info?.edition].some(field => liveEvent.test(normalize(field))) &&
    !namedEvent.test(album) && !namedEvent.test(title)) return
  return JSON.stringify([title, album, recording.key, recording.film, recording.special])
}

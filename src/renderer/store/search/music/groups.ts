import { QUALITYS } from '@common/constants'
import { heartId } from '@common/utils/heartId'
import type { PlaybackSource } from '@renderer/core/music/playbackSources'
import { versionChars } from '@renderer/utils/musicSdk/versionChars'

type Song = LX.Music.MusicInfoOnline
export interface VersionInfo {
  versionHints?: unknown[]
  edition?: string
  recordingBytes?: { hq?: unknown, lossless: unknown[] }
}
type Candidate = NonNullable<ReturnType<typeof identity>> & {
  song: Song
  seconds: number
  index: number
  bytes?: VersionInfo['recordingBytes']
}

// 保留完整的版本、年份、专场等限定词，只统一括号前空格、全半角和引号。
const normalize = (value: unknown) => typeof value === 'string'
  ? value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ').replace(/ \(/g, '(').replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
  : ''
const unknown = /^(?:未知(?:歌手|艺术家|专辑|歌曲)?|群星|默认专辑|单曲(?:发行)?|佚名|various artists|unknown(?: artist| album)?|n\/a|null|undefined|暂无专辑|无专辑|空|-+)$/u
const versionWords = [
  ...versionChars, 'remaster', 'remastered', 'edit', 'ver', 'version', 'explicit', 'clean', 'mono', 'stereo',
  'surround', 'dolby', 'atmos', '环绕', '全景声', '空间音频', '杜比', '黑胶', '重唱', '重新录制', '串烧',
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
  const release = normalizeAlbum(song.meta.albumName)
  const album = unknown.test(release) ? '' : release
  const artists = normalize(song.singer).split('、').map(name => name.trim()).sort()
  if ([title, ...artists].some(field => !field || unknown.test(field))) return
  const id = String(song.meta.songId).trim()
  if (!id || id === '0' || unknown.test(id) || (song.source === 'wy' && !heartId(song.meta.songId))) return

  // 已显示的版本留在完整标题中。副标题里的额外限定词也必须相符。
  const labels = new Set<string>()
  const credits = new Map<string, string>()
  let film: string | undefined
  let special = false
  const hints = Array.isArray(info?.versionHints) ? info.versionHints : []
  for (const field of [...hints, info?.edition]) {
    const raw = normalize(field)
    if (!raw || raw === name || raw === album) continue
    const hint = raw.replace(/^\(([^()]+)\)$/, '$1')
    // 原唱、词曲作者不代替演唱者。平台给出署名时，同一角色不能有冲突。
    const credit = /^(原唱|作者|作?词曲|作?词|作?曲)\s*:\s*(.+)$/.exec(hint)
    if (credit) {
      const role = credit[1].replace(/^作(?=[词曲])/, '')
      const names = credit[2].split(/[、/]/).map(n => n.trim()).sort().join('、')
      for (const part of role === '词曲' ? ['词', '曲'] : [role]) {
        if (credits.has(part) && credits.get(part) !== names) return
        credits.set(part, names)
      }
      if (!version.test(credit[2])) continue
    }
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
    if (field !== info?.edition && !version.test(hint) && !liveEvent.test(hint) && !namedEvent.test(hint)) continue
    if (title.includes('(' + hint + ')') || album.includes('(' + hint + ')') || sameEventAlias(hint, album)) continue
    labels.add(hint)
  }
  // 仅标注 Remix、重制等通用字样时无法判断混音师或母带批次。
  const ambiguous = /(?:^|\()(?:remix|mix|dj|混音|重制|remaster(?:ed)?)(?:版)?\)?$/
  if (ambiguous.test(title) || [...labels].some(label => ambiguous.test(label))) return
  const live = [title, album, ...labels].some(field => liveEvent.test(field) || namedEvent.test(field))
  const named = namedEvent.test(album) || namedEvent.test(title)
  return { key: JSON.stringify([title, artists, [...labels].sort()]), album, live, named, credits, film, special }
}

const sizeMiB = (song: Song, quality: LX.Quality) => {
  const match = /^(\d+(?:\.\d+)?)\s*mi?b$/i.exec(song.meta._qualitys[quality]?.size ?? '')
  return match ? Number(match[1]) : null
}

const sameSize = (a: Candidate, b: Candidate, q: LX.Quality) => {
  const size = sizeMiB(a.song, q)
  return size != null && size > 0 && size === sizeMiB(b.song, q)
}

// 电影名相同也可能有多个剪辑。仅在秒数和两档文件大小都能佐证时补全省略的「特别版」。
const matchesSpecial = (a: Candidate, b: Candidate) => a.film && a.film === b.film && a.seconds === b.seconds &&
  sameSize(a, b, '320k') && sameSize(a, b, 'flac')

const bytes = (value: unknown) => {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}

// 展示用 MiB 会舍入。跨发行匹配必须有同一档有损文件和至少一份无损文件的原始字节数。
const matchingBytes = (a: Candidate, b: Candidate) => {
  const hq = bytes(a.bytes?.hq)
  if (!hq || hq !== bytes(b.bytes?.hq)) return false
  const left = a.bytes?.lossless
  const right = b.bytes?.lossless
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  const sizes = right.map(bytes)
  return left.map(bytes).some(n => n != null && n > hq && sizes.includes(n))
}

const physical = /^(.+?)\s*(?:\(实体(?:cd|专辑)版\)|实体(?:cd|专辑)版)$/
const episode = /^(.+(?:第[一二三四五六七八九十\d]+季|(?:19|20)\d{2})第\d+期):\s*(?:踢馆赛|淘汰赛|排位赛|突围赛|资格赛|半决赛|总决赛)$/
const withoutYear = (album: string) => album.replace(/^([^\d]{2,})(?:19|20)\d{2} (.+(?:之战|之夜|赛|站|专场|演唱会|音乐会|音乐节))$/, '$1 $2')
const matchesAcrossAlbums = (a: Candidate, b: Candidate) => {
  if (a.seconds !== b.seconds || a.film !== b.film || a.special !== b.special || a.live !== b.live) return false
  const left = a.album
  const right = b.album
  if (left === right) return false
  // 同一实体发行的写法，或同一节目同一期省略赛制名。两边都有不同赛制名则不匹配。
  const base = physical.exec(left)?.[1]
  const samePhysical = !a.live && base != null && base === physical.exec(right)?.[1]
  if (samePhysical || episode.exec(left)?.[1] === right || episode.exec(right)?.[1] === left) {
    return sameSize(a, b, '128k') && sameSize(a, b, '320k')
  }
  if (!matchingBytes(a, b)) return false
  // 现场只允许一端省略年份，不能抹去两边不同的年份、季、期或场次。
  if (a.live) return withoutYear(left) === right || withoutYear(right) === left
  return !version.test(left.replace(/原声带/g, '')) && !version.test(right.replace(/原声带/g, ''))
}

export const compatibleCredits = (recordings: ReadonlyArray<{ credits: ReadonlyMap<string, string> }>) => {
  const credits = new Map<string, string>()
  for (const { credits: roles } of recordings) {
    for (const [role, name] of roles) {
      if (credits.has(role) && credits.get(role) !== name) return false
      credits.set(role, name)
    }
  }
  return true
}

const compatible = (cluster: Candidate[], sameFile = false) => {
  if (!sameFile && new Set(cluster.map(item => item.song.source)).size !== cluster.length) return false
  if (new Set(cluster.map(item => item.film).filter(Boolean)).size > 1) return false
  return compatibleCredits(cluster)
}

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

const albumClusters = (album: Candidate[]): Candidate[][] => {
  if (!album[0].album || (album[0].live && !album[0].named)) return album.map(item => [item])
  const specials = album.filter(item => item.special)
  const editions = Map.groupBy(album, item =>
    item.film && (item.special || specials.some(other => matchesSpecial(item, other))) ? item.film : '')
  return Array.from(editions.values()).flatMap(bucket =>
    durationClusters(bucket.sort((a, b) => a.seconds - b.seconds), albumToleranceSeconds))
}

const releaseName = (album: string) => album.replace(physical, '$1(实体cd版)')

// 只读音质对应的完整音频文件哈希，不拿歌曲 ID、封面或 MV 的哈希判断录音。
interface AudioFile {
  quality: LX.Quality
  hash: string
  seconds: number
  size: number | null
}

const audioFiles = (cluster: Candidate[]) => {
  const files: AudioFile[] = []
  const release = releaseName(cluster[0].album)
  if (!release || cluster.some(item => item.live || item.special || releaseName(item.album) !== release)) return files
  if (version.test(release.replace(physical, '$1').replace(/原声带/g, ''))) return files
  for (const { song, seconds } of cluster) {
    for (const q of QUALITYS) {
      const file = song.meta._qualitys[q]
      if (!file || !('hash' in file) || typeof file.hash !== 'string') continue
      const hash = file.hash.trim().toLowerCase()
      if (!/^[a-f0-9]{32}$/.test(hash) || /^(?:0{32}|f{32}|d41d8cd98f00b204e9800998ecf8427e)$/.test(hash)) continue
      const size = sizeMiB(song, q)
      if (size !== 0) files.push({ quality: q, hash, seconds, size })
    }
  }
  return files
}

// 同一档无损文件不一致时，不能只凭有损文件相同认定是同一母带。
const shareFile = (sets: AudioFile[][]) => {
  const lossless = ['flac', 'flac24bit', 'ape', 'wav']
  const compareLossless = lossless.some(q => sets.filter(set => set.some(f => f.quality === q)).length > 1)
  return sets[0].some(a => (!compareLossless || lossless.includes(a.quality)) && sets.every(set =>
    set.some(b => b.quality === a.quality && b.hash === a.hash && b.seconds === a.seconds &&
      (a.size == null || b.size == null || a.size === b.size))))
}

// 先按专辑与版本匹配，再用相同文件合并发行。每组都要直接匹配，不能通过第三张专辑传递。
const combineReleases = (clusters: Candidate[][], mode: 'metadata' | 'file') => {
  if (clusters.length < 2) return clusters
  const byFile = mode === 'file'
  const files = new Map<Candidate[], AudioFile[]>()
  if (byFile) {
    for (const cluster of clusters) files.set(cluster, audioFiles(cluster))
    if ([...files.values()].filter(items => items.length).length < 2) return clusters
  }
  const matches = new Map<Candidate[], Candidate[][]>()
  for (const a of clusters) {
    matches.set(a, clusters.filter(b => {
      if (a === b) return true
      if (byFile) return shareFile([files.get(a)!, files.get(b)!])
      return a.every(x => b.every(y => matchesAcrossAlbums(x, y)))
    }))
  }
  const result: Candidate[][] = []
  for (const [cluster, group] of matches) {
    if (group.length === 1) {
      result.push(cluster)
      continue
    }
    const members = group.flat()
    const durations = members.map(item => item.seconds)
    const samePeers = group.every(other => {
      const peers = matches.get(other)!
      return peers.length === group.length && peers.every((peer, j) => peer === group[j])
    })
    const unambiguous = samePeers && compatible(members, byFile) && Math.max(...durations) - Math.min(...durations) <= 2 &&
      (!byFile || shareFile(group.map(item => files.get(item)!)))
    if (!unambiguous) result.push(cluster)
    else if (group[0] === cluster) result.push(members)
  }
  return result
}

export const groupSongs = (songs: LX.Music.MusicInfo[], versions: ReadonlyMap<string, VersionInfo | null> = new Map()) => {
  const candidates: Candidate[] = []
  songs.forEach((song, index) => {
    if (song.source === 'local') return
    const match = /^(\d+):([0-5]\d)$/.exec(song.interval ?? '')
    if (!match) return
    const seconds = Number(match[1]) * 60 + Number(match[2])
    const info = versions.get(song.id)
    if (info === null) return
    const recording = identity(song, info)
    if (!recording || !Number.isSafeInteger(seconds) || seconds <= 0) return
    candidates.push({ song, seconds, index, ...recording, bytes: info?.recordingBytes })
  })

  const groups = new Map<string, Song[]>()
  const folded = new Set<Song>()
  for (const bucket of Map.groupBy(candidates, item => item.key).values()) {
    if (bucket.length < 2) continue
    const albums = Map.groupBy(bucket, item => item.album)
    const clusters = Array.from(albums.values()).flatMap(albumClusters)
    const releases = combineReleases(clusters, 'metadata')
    for (const cluster of combineReleases(releases, 'file')) {
      if (cluster.length < 2) continue
      const members = cluster.sort((a, b) => a.index - b.index).map(item => item.song)
      groups.set(members[0].id, members)
      for (const song of members.slice(1)) folded.add(song)
    }
  }
  return { groups, list: songs.filter(song => song.source === 'local' || !folded.has(song)) }
}

// 同一档可能有多个格式，保留每个可选文件，表格只合并列名。
export const qualityTier = (quality: LX.Quality) => {
  switch (quality) {
    case '128k':
    case '192k': return 'standard'
    case '320k': return 'high'
    case 'flac24bit': return 'hires'
    default: return 'lossless'
  }
}

interface SourceOption {
  song: Song
  quality?: LX.Quality
}

const playbackPlan = (options: SourceOption[], selected: SourceOption) => {
  // 保留全部专辑的手选入口。回退每个平台只尝试一次，优先选对应发行，红心跟随所选网易云 ID。
  const release = (song: Song) => releaseName(normalizeAlbum(song.meta.albumName))
  const selectedRelease = release(selected.song)
  const playback: PlaybackSource[] = [{ song: selected.song, quality: selected.quality }]
  let netease: Song | undefined = selected.song.source === 'wy' ? selected.song : undefined
  for (const [source, alternatives] of Map.groupBy(options, item => item.song.source)) {
    if (source === selected.song.source) continue
    const matching = alternatives.find(item => release(item.song) === selectedRelease)
    const { song, quality } = matching?.quality ? matching : alternatives[0]
    const fallback: PlaybackSource = { song, quality }
    if (source === 'wy') {
      netease = matching?.song ?? song
      if (netease !== song) fallback.likeTarget = netease
    }
    playback.push(fallback)
  }
  // 未聚合的歌曲继续允许播放器按原有规则搜索其他来源。
  if (options.length === 1) playback[0].allowSearchFallback = true
  return { netease, playback }
}

export const resolveGroup = (songs: Song[], supported: LX.QualityList, preferred: LX.Quality, choice?: string) => {
  const platforms = Map.groupBy(songs, song => song.source)
  const options = songs.map(song => {
    const qualities = QUALITYS.filter(q => song.meta._qualitys[q] && supported[song.source]?.includes(q))
    const quality = qualities.find(q => QUALITYS.indexOf(q) >= QUALITYS.indexOf(preferred)) ?? qualities.at(-1)
    const album = platforms.get(song.source)!.length > 1 ? song.meta.albumName : undefined
    return { song, qualities, quality, album }
  })
  const rank = (item: typeof options[number]) => item.qualities.length ? QUALITYS.indexOf(item.qualities[0]) : QUALITYS.length
  options.sort((a, b) => rank(a) - rank(b) || Number(b.song.source === 'wy') - Number(a.song.source === 'wy'))
  const releases = options.map(option => {
    const { song, qualities, album } = option
    const choices = (qualities.length ? qualities : [undefined]).map(quality => ({
      song, quality, album, key: song.source + ':' + (quality ?? '') + (platforms.get(song.source)!.length > 1 ? ':' + song.id : ''),
    }))
    const playable = choices.filter((choice): choice is typeof choice & { quality: LX.Quality } => choice.quality !== undefined)
    const cells = Map.groupBy(playable, c => qualityTier(c.quality))
    return { ...option, choices, cells, lines: Math.max(1, ...Array.from(cells.values(), cell => cell.length)) }
  })
  const choices = releases.flatMap(release => release.choices)
  const manual = choices.find(option => option.key === choice)
  const selected = manual ?? options[0]
  return {
    id: songs[0].id,
    count: platforms.size,
    choices,
    releases,
    highest: options[0].qualities[0],
    automatic: options[0],
    choice: manual?.key ?? '',
    selected,
    ...playbackPlan(options, selected),
  }
}

export type SourceGroup = ReturnType<typeof resolveGroup>

// 点某个发行的播放不改主行。已手选该发行时沿用手选音质，否则按全局偏好。
export const playbackForRelease = (group: SourceGroup, song: Song) => {
  if (group.selected.song === song) return group.playback
  const release = group.releases.find(item => item.song === song)
  if (release?.quality) return playbackPlan(group.releases, release).playback
}

// 只识别明确标注作品的用途说明。手游、怀旧服、场次和具体版本不能混同。
const themeCredit = (value: string) => {
  if (version.test(value) || liveEvent.test(value) || namedEvent.test(value)) return
  const credit = value.replace(/^([^《》()]+)端游(主题曲|片头曲|片尾曲|插曲)$/, '游戏《$1》$2')
    .replace(/^([^《》()]+)手游(主题曲|片头曲|片尾曲|插曲)$/, '手游《$1》$2')
  if (/^(?:游戏|手游|电影|电视剧|网剧)?《[^《》()]+》(主题曲|片头曲|片尾曲|插曲)$/.test(credit)) return credit
}

// 组外红心关联单独判断时长，仍须核对同一张专辑、完整署名和版本。
export const getReleaseIdentity = (song: Song, info?: VersionInfo) => {
  const album = normalizeAlbum(song.meta.albumName)
  if (!album || unknown.test(album)) return
  const full = normalize(song.name)
  const suffix = /^(.+)\(([^()]+)\)$/.exec(full)
  const theme = suffix ? themeCredit(suffix[2]) : undefined
  const show = suffix && /^.+第\d+期$/.test(suffix[2]) && !version.test(suffix[2]) && !liveEvent.test(suffix[2])
  const title = suffix && (theme != null || show) ? suffix[1] : full
  const hints = Array.isArray(info?.versionHints) ? info.versionHints : []
  let credit = theme
  for (const field of [...hints, info?.edition]) {
    const next = themeCredit(normalize(field))
    if (!next) continue
    if (credit && credit !== next) return
    credit = next
  }
  // 节目和期数仍作为完整的版本标签参与比较，只统一它在标题或别名中的位置。
  const details = show ? { ...info, versionHints: [...hints.filter(field => normalize(field) !== full), suffix[2]] } : info
  const recording = identity(title !== full ? { ...song, name: title } : song, details)
  if (!recording) return
  if ([title, album, ...hints, info?.edition].some(field => liveEvent.test(normalize(field))) &&
    !namedEvent.test(album) && !namedEvent.test(title)) return
  return {
    key: JSON.stringify([title, album, recording.key, recording.film, recording.special]),
    credits: recording.credits,
    theme: credit,
    subtitleInTitle: title !== full,
  }
}

import { LIST_IDS } from '../constants'
import defaultSetting from '../defaultSetting'
import { langList } from '../../lang'
import { fixNewMusicInfoQuality, toNewMusicInfo } from './tools'
import { isSourceListSyncState } from './listSync'
import migrateSetting from './migrateSetting'

// 历史备份中仍可包含百度和虾米来源，保留歌曲及其原始标识。
const sources = new Set(['kw', 'kg', 'tx', 'wy', 'mg', 'bd', 'xm'])
const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const identifier = (v: unknown) => nonempty(v) || (typeof v === 'number' && Number.isSafeInteger(v))
const record = (v: unknown): v is Record<string, any> => v !== null && typeof v === 'object' && !Array.isArray(v)

export class InvalidBackupError extends Error {}

function check(valid: unknown): asserts valid {
  if (!valid) throw new InvalidBackupError('Invalid backup')
}

const parseTrack = (raw: unknown, legacy: boolean): LX.Music.MusicInfo => {
  check(record(raw))
  if (legacy) check(identifier(raw.songmid))
  const music = legacy ? toNewMusicInfo(raw) : raw as LX.Music.MusicInfo
  check(nonempty(music.id) && record(music.meta) && identifier(music.meta.songId))
  // 酷我旧格式用数字 0 表示未知时长。本地文件曾可能保留只有空格的标题标签。
  if (raw.interval === 0) music.interval = null
  if (music.source === 'local' && typeof music.name === 'string' && !music.name.trim() && nonempty(music.meta.filePath)) {
    music.name = music.meta.filePath.split(/[\\/]/).at(-1)!.replace(/\.[^.]+$/, '').trim()
  }
  check(nonempty(music.name))
  check((music.singer == null || typeof music.singer === 'string') && (music.interval == null || typeof music.interval === 'string'))
  check(music.meta.albumName == null || typeof music.meta.albumName === 'string')
  music.singer ??= ''
  music.interval ??= null
  music.meta.albumName ??= ''
  if (music.source === 'local') check(nonempty(music.meta.filePath))
  else {
    check(sources.has(music.source) && record(music.meta._qualitys) && Array.isArray(music.meta.qualitys))
    // 数组空位序列化后会变成 null，不能用 every 跳过。
    for (const quality of music.meta.qualitys) check(record(quality) && nonempty(quality.type))
    check(Object.values(music.meta._qualitys).every(record))
    // 旧酷狗用 songmid 和 hash 拼接 ID，缺少 hash 会让不同版本被当成同一首歌。
    if (music.source === 'kg') check(nonempty(music.meta.hash))
    if (music.source === 'tx') check(nonempty(music.meta.strMediaMid))
    if (music.source === 'mg') {
      check(identifier(music.meta.copyrightId))
      music.meta.copyrightId = String(music.meta.copyrightId)
    }
  }
  return fixNewMusicInfoQuality(music)
}

// 来源 SDK 返回旧版字段。收藏和更新时按备份相同的规则逐首转换，避免写入无法恢复的歌曲。
export const parseSourceTrack = (raw: unknown): LX.Music.MusicInfoOnline => {
  try {
    const music = parseTrack(raw, true)
    check(music.source !== 'local')
    return music
  } catch (cause) {
    throw new Error('incomplete source list', { cause })
  }
}

const parseList = (value: unknown, legacy: boolean, defaultOnly = false): LX.List.UserListInfoFull => {
  check(record(value) && Array.isArray(value.list))
  if (!defaultOnly) check(identifier(value.id))
  const id = defaultOnly ? LIST_IDS.DEFAULT : String(value.id)
  check(id !== LIST_IDS.TEMP && id !== LIST_IDS.DOWNLOAD)
  const name = value.name ?? (id === LIST_IDS.DEFAULT ? 'list__name_default' : id === LIST_IDS.LOVE ? 'list__name_love' : undefined)
  check(nonempty(name))
  const source = value.source ?? undefined
  const sourceListId = value.sourceListId == null ? undefined : String(value.sourceListId)
  if (source != null || sourceListId != null) check(sources.has(source) && identifier(value.sourceListId))
  const locationUpdateTime = value.locationUpdateTime ?? null
  check(locationUpdateTime === null || Number.isFinite(locationUpdateTime))
  const sourceSyncState = value.sourceSyncState
  if (sourceSyncState != null) check(isSourceListSyncState(sourceSyncState, source, sourceListId))
  // 保留首次出现的歌曲。旧版 ID 不一定包含 hash，不能据此合并酷狗的不同版本。
  const tracks = new Map<string, LX.Music.MusicInfo>()
  for (const item of value.list) {
    const music = parseTrack(item, legacy)
    const previous = tracks.get(music.id)
    if (!previous) tracks.set(music.id, music)
    else if (previous.source === 'kg' || music.source === 'kg') {
      check(previous.source === 'kg' && music.source === 'kg' && previous.meta.hash === music.meta.hash)
    }
  }
  return { id, name, list: [...tracks.values()], source, sourceListId, sourceSyncState, locationUpdateTime }
}

const settingOptions: Partial<Record<keyof LX.AppSetting, readonly unknown[]>> = {
  'common.fontSize': [14, 15, 16, 17, 18, 19],
  'common.langId': [null, ...langList.map(item => item.locale)],
  'download.maxDownloadNum': [1, 2, 3, 4, 5, 6],
  'player.togglePlayMethod': ['listLoop', 'random', 'list', 'singleLoop', 'none'],
  'list.addMusicLocationType': ['top', 'bottom'],
  'sync.mode': ['server', 'client'],
}

const parseSettings = (data: unknown, legacy: boolean): Partial<LX.AppSetting> => {
  check(record(data))
  const values = legacy ? migrateSetting(data) : data
  const settings: Partial<LX.AppSetting> = {}
  for (const key of Object.keys(defaultSetting) as Array<keyof LX.AppSetting>) {
    const value = values[key]
    if (value === undefined || key === 'version') continue
    if (key === 'player.waitPlayEndStopTime') {
      // 旧定时弹窗保存数字分钟数，空字符串表示尚未设置。
      const minutes = typeof value === 'number' ? String(value) : value
      check(typeof minutes === 'string' && (minutes === '' || (/^[1-9]\d*$/.test(minutes) && Number(minutes) <= 1440)))
      settings[key] = minutes
      continue
    }
    const initial = defaultSetting[key]
    const options = settingOptions[key]
    if (options) check(options.includes(value))
    else if (initial === null) check(value === null || Number.isFinite(value))
    else check(typeof value === typeof initial && (typeof value !== 'number' || Number.isFinite(value)))
    if (key === 'player.volume') check(value >= 0 && value <= 1)
    if (key === 'player.playbackRate') check(value >= 0.5 && value <= 2)
    if (key === 'sync.server.maxSsnapshotNum') check(Number.isSafeInteger(value) && value > 0)
    Object.assign(settings, { [key]: value })
  }
  check(Object.keys(settings).length)
  settings['common.isAgreePact'] = false
  return settings
}

export type BackupKind = 'all' | 'lists' | 'part' | 'settings'
const supported = {
  all: ['allData', 'allData_v2'],
  lists: ['defautlList', 'playList', 'playList_v2'],
  part: ['playListPart', 'playListPart_v2'],
  settings: ['setting', 'setting_v2'],
}

interface Backup {
  lists?: LX.List.UserListInfoFull[]
  settings?: Partial<LX.AppSetting>
}

/** 类型不匹配交给原有的导入入口提示，内容损坏则在写入之前整份拒绝。 */
export const parseBackup = (input: unknown, kind: BackupKind): Backup | null => {
  check(record(input) && nonempty(input.type))
  if (!supported[kind].includes(input.type)) return null
  const legacy = !input.type.endsWith('_v2')
  if (kind === 'settings') return { settings: parseSettings(input.data, legacy) }
  if (kind === 'part') return { lists: [parseList(input.data, legacy)] }
  const settings = kind === 'all' ? parseSettings(input.setting, legacy) : undefined
  // 0.6.2 及以前版本仅含默认列表，保留当时的类型拼写。
  if (input.type === 'defautlList' || (input.type === 'allData' && input.defaultList != null)) {
    return { lists: [parseList(kind === 'all' ? input.defaultList : input.data, true, true)], settings }
  }
  const raw = kind === 'all' ? input.playList : input.data
  check(Array.isArray(raw) && raw.length)
  const lists = raw.map(item => parseList(item, legacy))
  check(new Set(lists.map(item => item.id)).size === lists.length)
  return { lists, settings }
}

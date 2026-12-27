import { storedId, storedInterval } from '@common/utils/playlistId'
import { LIST_IDS } from '@common/constants'
import { File, LIST_SYNC_CHANGED } from '@common/constants_sync'
import { toMD5 } from '@common/utils/nodejs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

type Song = LX.Music.MusicInfo
type Layout = Array<keyof Song>
const keys: Layout = ['id', 'name', 'singer', 'source', 'interval', 'meta']
const nullable = ['source', 'sourceListId', 'locationUpdateTime'] as const

// 旧端按热缓存键序确认。键序只在本次连接使用，数字身份按配对隔离，不能从 '7.0' 猜测原始类型。
type PendingRemovals = Array<[string, Array<[number, string]>]>
interface Aliases { lists: number[], songs: Array<[string, number[]]>, removals?: PendingRemovals }
interface SongLayout { id: string, fields: Layout, zero?: boolean }

// 只在等待重放期间核对原行，避免中断后误删用户用同一个键换入的新歌。
const rowKey = ({ name, singer, source, interval, meta }: Song) =>
  toMD5(JSON.stringify([name, singer, source, storedInterval(interval), meta]))

// 不在来源歌单上重放普通删除。它们另有来源基线和手动编辑意图。
const ordinaryLists = (data: LX.Sync.List.ListData) => {
  const lists = new Map<string, Song[]>([[LIST_IDS.DEFAULT, data.defaultList], [LIST_IDS.LOVE, data.loveList]])
  for (const list of data.userList) {
    if (!list.source && !list.sourceListId) lists.set(storedId(list.id), list.list)
  }
  return lists
}

export class LegacyFormat {
  private readonly entries = new Map<string, { id: string, omitted: Array<typeof nullable[number]> }>()
  private readonly layouts = new Map<string, Map<string, SongLayout>>()
  private phase?: 'checked' | 'merging'
  removals: PendingRemovals = []

  // v0.0.10 客户端只需要增量里的原键，无需为它保存歌曲字段顺序。
  constructor(private readonly idsOnly = false) {}

  get hasSongLayouts() { return !!this.layouts.size }

  restore({ lists, songs, removals = [] }: Aliases) {
    for (const id of lists) {
      if (!Number.isSafeInteger(id)) throw new Error('Invalid numeric list alias')
      this.entries.set(storedId(id), { id: id as unknown as string, omitted: [] })
    }
    for (const [listId, ids] of songs) {
      if (typeof listId !== 'string' || !Array.isArray(ids)) throw new Error('Invalid music aliases')
      const layouts = new Map<string, SongLayout>()
      for (const id of ids) {
        if (!Number.isSafeInteger(id)) throw new Error('Invalid numeric music alias')
        layouts.set(storedId(id), { id: id as unknown as string, fields: keys })
      }
      this.layouts.set(listId, layouts)
    }
    for (const [listId, ids] of removals) {
      if (typeof listId !== 'string' || !Array.isArray(ids) ||
        !ids.every(([id, key]) => Number.isSafeInteger(id) && typeof key === 'string' && /^[a-f0-9]{32}$/.test(key))) {
        throw new Error('Invalid numeric removals')
      }
    }
    this.removals = removals
  }

  aliases() {
    const data: Aliases = { lists: [], songs: [] }
    for (const { id } of this.entries.values()) if (typeof id === 'number') data.lists.push(id)
    for (const [listId, layouts] of this.layouts) {
      const ids: number[] = []
      for (const { id } of layouts.values()) if (typeof id === 'number') ids.push(id)
      if (ids.length) data.songs.push([listId, ids])
    }
    if (this.removals.length) data.removals = this.removals
    return data.lists.length || data.songs.length || data.removals ? JSON.stringify(data) : undefined
  }

  // v0.0.12 仅在有共同快照时先查摘要再取全量。首次同步或用户选择覆盖时不推断删除。
  checkSnapshot() { this.phase = 'checked' }
  readForMerge(local: LX.Sync.List.ListData) {
    this.phase = this.phase === 'checked' ? 'merging' : undefined
    if (!this.phase) this.removals = []
    if (!this.removals.length) return
    // 重连时，旧端合并同键冲突会保留它自己的行。先按本机当前内容撤销已经过期的删除。
    const lists = ordinaryLists(local)
    this.removals = this.removals.map(([listId, pending]): PendingRemovals[number] => {
      const list = lists.get(listId)
      if (!list) return [listId, []]
      const current = new Map(list.map(song => [song.id, song]))
      return [listId, pending.filter(([id, key]) => {
        const song = current.get(storedId(id))
        // 中断后用户又删过一次，旧端仍可能按数字基线把文本键合并回来。
        return !song || rowKey(song) === key
      })]
    }).filter(([, pending]) => pending.length)
  }

  coldRemovals(local: LX.Sync.List.ListData, incoming: LX.Sync.List.ListData) {
    if (this.phase !== 'merging' || !this.layouts.size || this.removals.length) return
    const before = ordinaryLists(local)
    const after = ordinaryLists(incoming)
    const missing: PendingRemovals = []
    for (const [listId, layouts] of this.layouts) {
      const current = before.get(listId)
      const merged = after.get(listId)
      if (!current || !merged) continue
      const present = new Set(current.map(song => song.id))
      const removed: Array<[number, string]> = []
      for (const song of merged) {
        const alias = layouts.get(song.id)?.id
        if (typeof alias === 'number' && !present.has(song.id)) removed.push([alias, rowKey(song)])
      }
      if (removed.length) missing.push([listId, removed])
    }
    if (missing.length) return missing
  }

  // 只删已知数字别名对应的 SQLite 文本键。例如数字 7 对应 "7.0"，与 "7" 互不影响。
  async replayRemovals() {
    const db = global.lx.worker.dbService
    for (const [listId, pending] of this.removals) {
      for (let offset = 0; offset < pending.length; offset += 500) {
        const batch = pending.slice(offset, offset + 500)
        const ids = batch.map(([id]) => storedId(id))
        try {
          const result = await db.queryPlaylist({ type: 'tracks', listId, ids })
          if (result.type !== 'tracks') throw new Error('Invalid playlist response')
          if (listId !== LIST_IDS.DEFAULT && listId !== LIST_IDS.LOVE) {
            const list = (await db.getAllUserList()).find(item => item.id === listId)
            if (!list || list.source || list.sourceListId) break
          }
          const matching = ids.filter((id, i) => {
            const track = result.tracks[i]
            return track?.id === id && rowKey(track) === batch[i][1]
          })
          if (!matching.length) continue
          await global.lx.event_list.list_music_remove(listId, matching, true, undefined, undefined, result.revision)
        } catch (err) {
          if (err instanceof Error && err.message.includes('PLAYLIST_NOT_FOUND')) break
          if (err instanceof Error && err.message.includes('PLAYLIST_STALE')) throw new Error(LIST_SYNC_CHANGED)
          throw err
        }
      }
    }
    this.removals = []
  }

  get needed() {
    return this.entries.size > 0 || this.layouts.size > 0
  }

  private directory(list: LX.List.UserListInfo) {
    const omitted = this.idsOnly ? [] : nullable.filter(key => list[key] === undefined)
    const id = storedId(list.id)
    if (omitted.length || id !== list.id) this.entries.set(id, { id: list.id, omitted })
    else this.entries.delete(id)
  }

  private songs(id: string, songs: Song[]) {
    id = storedId(id)
    let layouts = this.layouts.get(id)
    const shared = new Map<string, Layout>()
    for (const song of songs) {
      if (this.idsOnly && typeof song.id !== 'number') continue
      const fields = Object.keys(song).filter((key): key is keyof Song => keys.includes(key as keyof Song))
      const key = storedId(song.id)
      const zero = typeof song.interval === 'number' && song.interval === 0
      if (!zero && key === song.id && fields.length === keys.length && fields.every((key, index) => keys[index] === key)) continue
      if (!layouts) this.layouts.set(id, layouts = new Map())
      const order = fields.join(',')
      if (!shared.has(order)) shared.set(order, fields)
      layouts.set(key, { id: song.id, fields: shared.get(order)!, zero })
    }
  }

  replace(data: LX.Sync.List.ListData) {
    this.entries.clear()
    this.layouts.clear()
    this.songs(LIST_IDS.DEFAULT, data.defaultList)
    this.songs(LIST_IDS.LOVE, data.loveList)
    for (const list of data.userList) {
      this.directory(list)
      this.songs(list.id, list.list)
    }
  }

  // 旧端的热缓存按 JS 严格相等查找成员。删除或移动时要发回它原先使用的数字键。
  outgoing(message: LX.Sync.List.ActionList): LX.Sync.List.ActionList {
    if (!this.needed) return message
    const list = (id: string) => this.entries.get(id)?.id ?? id
    const member = (id: string, key: string) => this.layouts.get(id)?.get(key)?.id ?? key
    const ids = (id: string, keys: string[]) => keys.map(key => member(id, key))
    const music = (id: string, song: Song) => ({ ...song, id: member(id, song.id) })
    const { action, data } = message
    if (message.sourceEdits) {
      const sourceEdits = message.sourceEdits.map(edit => ({
        ...edit, listId: list(edit.listId), addedIds: ids(edit.listId, edit.addedIds), removedIds: ids(edit.listId, edit.removedIds),
      }))
      message = { ...message, sourceEdits }
    }
    switch (action) {
      case 'list_remove': case 'list_music_clear': return { ...message, action, data: data.map(list) }
      case 'list_update': return { ...message, action, data: data.map(item => ({ ...item, id: list(item.id) })) }
      case 'list_update_position': return { ...message, action, data: { ...data, ids: data.ids.map(list) } }
      case 'list_music_add': return { ...message, action, data: { ...data, id: list(data.id) } }
      case 'list_music_overwrite': return { ...message, action, data: { ...data, listId: list(data.listId) } }
      case 'list_music_move': {
        const musicInfos = data.musicInfos.map(song => music(data.fromId, song))
        return { ...message, action, data: { ...data, fromId: list(data.fromId), toId: list(data.toId), musicInfos } }
      }
      case 'list_music_update': return { ...message, action, data: data.map(item => ({ id: list(item.id), musicInfo: music(item.id, item.musicInfo) })) }
      case 'list_music_remove': return { ...message, action, data: { ...data, listId: list(data.listId), ids: ids(data.listId, data.ids) } }
      case 'list_music_update_position': return { ...message, action, data: { ...data, listId: list(data.listId), ids: ids(data.listId, data.ids) } }
      default: return message
    }
  }

  private remove(listId: string, ids: string[]) {
    const id = storedId(listId)
    const layouts = this.layouts.get(id)
    if (!layouts) return
    for (const key of ids) layouts.delete(storedId(key))
    if (!layouts.size) this.layouts.delete(id)
  }

  apply({ action, data, sourceEdits }: LX.Sync.List.ActionList, readsDirectoryOnMove: boolean) {
    // 来自旧端的覆盖也可能是连接内第一次携带原始歌单键的操作。
    if (action === 'list_music_overwrite' && typeof data.listId === 'number') {
      const id = storedId(data.listId)
      if (!this.entries.has(id)) this.entries.set(id, { id: data.listId, omitted: [] })
    }
    switch (action) {
      case 'list_data_overwrite': this.replace(data); break
      case 'list_create':
        for (const list of data.listInfos) this.directory(list)
        break
      case 'list_remove':
        for (const id of data) this.layouts.delete(storedId(id))
        this.entries.clear()
        break
      case 'list_update': this.entries.clear(); break
      case 'list_update_position':
        if (readsDirectoryOnMove) this.entries.clear()
        break
      case 'list_music_overwrite':
        this.layouts.delete(storedId(data.listId))
        this.songs(data.listId, data.musicInfos)
        break
      case 'list_music_add': this.songs(data.id, data.musicInfos); break
      case 'list_music_move':
        this.remove(data.fromId, data.musicInfos.map(song => song.id))
        this.songs(data.toId, data.musicInfos)
        break
      case 'list_music_remove':
        this.remove(data.listId, data.ids)
        break
      case 'list_music_clear':
        for (const id of data) {
          const edit = sourceEdits?.find(edit => storedId(edit.listId) === storedId(id))
          if (edit) this.remove(id, edit.removedIds)
          else this.layouts.delete(storedId(id))
        }
        break
    }
  }

  project(data: LX.Sync.List.ListData): LX.Sync.List.ListData {
    const songs = (id: string, list: Song[]) => {
      const layouts = this.layouts.get(id)
      if (!layouts?.size) return list
      return list.map(song => {
        const layout = layouts.get(song.id)
        if (!layout) return song
        // 未出现在原布局中的字段若已有值，必须参与摘要。
        const result = { ...Object.fromEntries(layout.fields.map(key => [key, song[key]])), ...song, id: layout.id }
        if (song.interval == null && layout.zero) Reflect.set(result, 'interval', 0)
        if (song.interval == null && !layout.fields.includes('interval')) Reflect.deleteProperty(result, 'interval')
        return result
      })
    }
    return {
      defaultList: songs(LIST_IDS.DEFAULT, data.defaultList),
      loveList: songs(LIST_IDS.LOVE, data.loveList),
      userList: data.userList.map(list => {
        const entry = { ...list, list: songs(list.id, list.list) }
        const format = this.entries.get(list.id)
        if (!format) return entry
        entry.id = format.id
        for (const key of format.omitted) {
          if (entry[key] == null) Reflect.deleteProperty(entry, key)
        }
        return entry
      }),
    }
  }
}

const formats = new WeakMap<LX.Sync.Client.Socket, LegacyFormat>()

const peers = new WeakMap<LX.Sync.Server.Socket, LegacyFormat>()
export const legacyPeerFormat = (socket: LX.Sync.Server.Socket) => {
  if (!socket.feature.list || socket.feature.list.sourceListSync) return
  if (socket.keyInfo?.isMobile) return
  let format = peers.get(socket)
  if (!format) peers.set(socket, format = new LegacyFormat(true))
  return format
}
export const rememberLegacyPeer = (socket: LX.Sync.Server.Socket, data?: LX.Sync.List.ListData) => {
  if (data) legacyPeerFormat(socket)?.replace(data)
  else peers.delete(socket)
}

// 按配对恢复数字别名和未完成的删除，不保存歌曲、地址或整库摘要。
const files = new WeakMap<LegacyFormat, { file: string, saved?: string }>()
let pending = Promise.resolve()
export const setLegacyFormat = async(socket: LX.Sync.Client.Socket, enabled: boolean) => {
  formats.delete(socket)
  if (!enabled) return
  const format = new LegacyFormat()
  const id = socket.data?.keyInfo?.clientId
  if (id) {
    const file = path.join(global.lxDataPath, File.clientDataPath, `playlist-ids-${toMD5(id)}.json`)
    await pending
    const saved = await fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
      return undefined
    })
    if (saved !== undefined) format.restore(JSON.parse(saved))
    files.set(format, { file, saved })
  }
  formats.set(socket, format)
}

export const saveLegacyIds = async(format: LegacyFormat) => {
  const state = files.get(format)
  if (!state) return
  const data = format.aliases()
  const task = pending.then(async() => {
    if (state.saved === data) return
    const { file } = state
    if (data === undefined) await fs.rm(file, { force: true })
    else {
      const tmp = `${file}.${randomUUID()}.tmp`
      await fs.mkdir(path.dirname(file), { recursive: true })
      try {
        await fs.writeFile(tmp, data, { mode: 0o600 })
        await fs.rename(tmp, file)
      } finally {
        await fs.rm(tmp, { force: true })
      }
    }
    state.saved = data
  })
  pending = task.catch(() => {})
  await task
}

export const legacyFormat = (socket: LX.Sync.Client.Socket) => formats.get(socket)

import { accountSourceListEdits, isSourceListSyncState, mergeSourceListReplicas } from '@common/utils/listSync'
import { storedId, storedInterval, storedSongs } from '@common/utils/playlistId'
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
// 兼容旧配对存储的原数字。新记录的文本键只保留指纹，避免写入本地文件路径。
type PendingRemovals = Array<[string, Array<[number | string, string]>]>
interface Readd { listId: string, source: LX.OnlineSource, sourceListId: string, resetId?: string, songs: Song[] }
interface Aliases {
  lists: number[]
  songs: Array<[string, number[]]>
  members?: Array<[number, string[]]>
  deleted?: Array<[number, string[]]>
  removals?: PendingRemovals
  readds?: Readd[]
}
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
  private readonly entries = new Map<string, { id: string, omitted: Array<typeof nullable[number]>, members?: Set<string>, deleted?: Set<string> }>()
  private readonly layouts = new Map<string, Map<string, SongLayout>>()
  private phase?: 'checked' | 'merging'
  removals: PendingRemovals = []
  readds: Readd[] = []
  // v0.0.10 不回传条件摘要，也没有失败重试。只在有共同快照的合并中使用刚读出的版本。
  expected?: string
  needsRefresh = false

  // 仅连接旧桌面服务端时记录普通数字歌单成员。v0.0.10 不核对回写摘要，无需记录字段顺序。
  constructor(private readonly mode: 'compare' | 'client' | 'server' | 'v10' = 'compare') {}

  private get idsOnly() { return this.mode === 'v10' || this.mode === 'server' }

  get hasSongLayouts() { return !!this.layouts.size }

  restore({ lists, songs, members = [], deleted = [], removals = [], readds = [] }: Aliases) {
    for (const id of lists) {
      if (!Number.isSafeInteger(id)) throw new Error('Invalid numeric list alias')
      this.entries.set(storedId(id), { id: id as unknown as string, omitted: [] })
    }
    for (const [kind, groups] of [['members', members], ['deleted', deleted]] as const) {
      for (const [id, keys] of groups) {
        const entry = this.entries.get(storedId(id))
        if (!entry || !Number.isSafeInteger(id) || !Array.isArray(keys) || !keys.every(key => typeof key === 'string' && /^[a-f0-9]{32}$/.test(key))) {
          throw new Error('Invalid numeric list members')
        }
        entry[kind] = new Set(keys)
      }
    }
    for (const item of readds) {
      if (typeof item.listId !== 'string' || typeof item.source !== 'string' || typeof item.sourceListId !== 'string' ||
        !Array.isArray(item.songs) || !item.songs.every(song => typeof song?.id === 'string' && song.id && song.meta)) {
        throw new Error('Invalid source list additions')
      }
    }
    this.readds = readds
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
        !ids.every(([id, key]) => (Number.isSafeInteger(id) || (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id))) && typeof key === 'string' && /^[a-f0-9]{32}$/.test(key))) {
        throw new Error('Invalid numeric removals')
      }
    }
    this.removals = removals
  }

  aliases() {
    const data: Aliases = { lists: [], songs: [] }
    for (const { id, members, deleted } of this.entries.values()) {
      if (typeof id !== 'number') continue
      data.lists.push(id)
      if (members) (data.members ??= []).push([id, [...members]])
      if (deleted?.size) (data.deleted ??= []).push([id, [...deleted]])
    }
    for (const [listId, layouts] of this.layouts) {
      const ids: number[] = []
      for (const { id } of layouts.values()) if (typeof id === 'number') ids.push(id)
      if (ids.length) data.songs.push([listId, ids])
    }
    if (this.removals.length) data.removals = this.removals
    if (this.readds.length) data.readds = this.readds
    return data.lists.length || data.songs.length || this.removals.length || this.readds.length ? JSON.stringify(data) : undefined
  }

  // 旧桌面端仅在有共同快照时先查摘要再取全量。首次同步或用户选择覆盖时不推断删除。
  checkSnapshot() { this.phase = 'checked' }
  get merging() { return this.phase === 'merging' }
  readForMerge(local: LX.Sync.List.ListData) {
    this.phase = this.phase === 'checked' ? 'merging' : undefined
    if (!this.phase) {
      this.removals = []
      this.readds = []
    }
    if (!this.removals.length) return
    // 重连时，旧端合并同键冲突会保留它自己的行。先按本机当前内容撤销已经过期的删除。
    const lists = ordinaryLists(local)
    this.removals = this.removals.map(([listId, pending]): PendingRemovals[number] => {
      const list = lists.get(listId)
      if (!list) return [listId, []]
      const current = new Map(list.map(song => [toMD5(song.id), song]))
      return [listId, pending.filter(([id, key]) => {
        const song = current.get(typeof id === 'number' ? toMD5(storedId(id)) : id)
        // 中断后用户又删过一次，旧端仍可能按数字基线把文本键合并回来。
        return !song || rowKey(song) === key
      })]
    }).filter(([, pending]) => pending.length)
  }

  private mergeSource(list: LX.List.UserListInfoFull, source: LX.List.UserListInfoFull, deleted: Set<string> | undefined, readds: Readd[]) {
    // 目录键切换后旧端未合并两份来源状态。沿用来源合并规则，不把缺项直接解释成删除。
    const replica = (item: LX.List.UserListInfoFull) => ({
      musicInfos: storedSongs(item.list),
      sourceSyncState: isSourceListSyncState(item.sourceSyncState, list.source, list.sourceListId) ? item.sourceSyncState : undefined,
    })
    const first = replica(list)
    const second = replica(source)
    if (deleted?.size && first.sourceSyncState && second.sourceSyncState) {
      // 双方原来都删过的歌，单方加回不是并发删除。旧端没有匹配到数字目录的基线，
      // 会在下一轮继续用旧删除覆盖本机加回。待它确认文本基线后再重放这些行。
      const remote = first.sourceSyncState
      const current = second.sourceSyncState
      const shared = (id: string) => deleted.has(toMD5(id))
      const restored = new Set(remote.localAddedIds.filter(shared))
      second.sourceSyncState = { ...current, localRemovedIds: current.localRemovedIds.filter(id => !restored.has(id)) }
      const absent = new Set(remote.localRemovedIds.filter(shared))
      const added = new Set(current.localAddedIds)
      const songs = source.list.filter(song => absent.has(song.id) && added.has(song.id))
      if (songs.length && !this.readds.length) {
        readds.push({ listId: list.id, source: remote.source, sourceListId: remote.sourceListId, resetId: remote.resetId, songs })
      }
    }
    const merged = mergeSourceListReplicas(first, second, undefined, 'bottom')
    return { ...list, list: merged.musicInfos, sourceSyncState: merged.sourceSyncState }
  }

  coldEdits(local: LX.Sync.List.ListData, incoming: LX.Sync.List.ListData) {
    const replacements = new Map<string, LX.List.UserListInfoFull>()
    const missing: PendingRemovals = []
    const readds: Readd[] = []
    if (this.phase !== 'merging') return { replacements, removals: undefined, readds: undefined }
    const before = ordinaryLists(local)
    const after = ordinaryLists(incoming)
    // 旧端把数字目录冷读成文本后，按严格相等会跳过客户端整单。仅补回基线外的新增，
    // 否则会把对端离线删除的成员也带回来。旧配对没有成员记录时优先保留两端现有数据。
    const switched = new Set<string>()
    const sources = new Map(local.userList.filter(list => list.source && list.sourceListId).map(list => [list.id, list]))
    for (const list of incoming.userList) {
      const entry = this.entries.get(list.id)
      if (typeof entry?.id !== 'number') continue
      const source = sources.get(list.id)
      if (source && source.source === list.source && source.sourceListId === list.sourceListId) {
        replacements.set(list.id, this.mergeSource(list, source, entry.deleted, readds))
        continue
      }
      const current = before.get(list.id)
      if (!current || !after.has(list.id)) continue
      switched.add(list.id)
      const received = new Set(list.list.map(song => storedId(song.id)))
      const added = current.filter(song => !received.has(song.id) && !entry.members?.has(toMD5(song.id)))
      if (added.length) replacements.set(list.id, { ...list, list: list.list.concat(added) })
    }
    for (const listId of new Set([...switched, ...this.layouts.keys()])) {
      const current = before.get(listId)
      const merged = after.get(listId)
      if (!current || !merged) continue
      const members = switched.has(listId) ? this.entries.get(listId)?.members : undefined
      if (this.removals.length) continue
      const layouts = this.layouts.get(listId)
      const present = new Set(current.map(song => song.id))
      const removed: PendingRemovals[number][1] = []
      for (const song of merged) {
        const id = storedId(song.id)
        if (present.has(id)) continue
        const alias = layouts?.get(song.id)?.id
        if (typeof alias === 'number') removed.push([alias, rowKey(song)])
        else if (members?.has(toMD5(id))) removed.push([toMD5(id), rowKey(song)])
      }
      if (removed.length) missing.push([listId, removed])
    }
    return { replacements, removals: missing.length ? missing : undefined, readds: readds.length ? readds : undefined }
  }

  async replaySourceAdds() {
    const db = global.lx.worker.dbService
    for (const item of this.readds) {
      const { listId, source, sourceListId, resetId } = item
      try {
        const { revision } = await db.queryPlaylist({ type: 'summary', listId })
        const { musicInfos, sourceSyncState } = await db.getSourceListData(listId)
        if (!isSourceListSyncState(sourceSyncState, source, sourceListId) || sourceSyncState.resetId !== resetId) continue
        const removed = new Set(sourceSyncState.localRemovedIds)
        for (const song of musicInfos) removed.delete(song.id)
        const additions = item.songs.filter(song => removed.delete(song.id))
        if (!additions.length) continue
        const songs = musicInfos.concat(additions)
        const state = accountSourceListEdits(sourceSyncState, songs.map(song => song.id), 'bottom')
        await global.lx.event_list.list_music_overwrite(listId, songs, true, state, undefined, undefined, undefined, revision)
      } catch (err) {
        if (err instanceof Error && err.message.includes('PLAYLIST_NOT_FOUND')) continue
        if (err instanceof Error && err.message.includes('PLAYLIST_STALE')) throw new Error(LIST_SYNC_CHANGED)
        throw err
      }
    }
    this.readds = []
  }

  // 用 SQLite 成员键和原行校验值复核，不会将数字 7 和字符串 "7" 混为一谈。
  async replayRemovals() {
    const db = global.lx.worker.dbService
    for (const [listId, pending] of this.removals) {
      try {
        const keys = new Map<string, string>()
        if (pending.some(([id]) => typeof id === 'string')) {
          const order = await db.queryPlaylist({ type: 'ids', listId })
          if (order.type !== 'ids') throw new Error('Invalid playlist response')
          for (const id of order.ids) keys.set(toMD5(id), id)
        }
        const rows = new Map<string, string>()
        for (const [key, hash] of pending) {
          const id = typeof key === 'number' ? storedId(key) : keys.get(key)
          if (id) rows.set(id, hash)
        }
        const all = [...rows.keys()]
        for (let offset = 0; offset < all.length; offset += 500) {
          const ids = all.slice(offset, offset + 500)
          const result = await db.queryPlaylist({ type: 'tracks', listId, ids })
          if (result.type !== 'tracks') throw new Error('Invalid playlist response')
          if (listId !== LIST_IDS.DEFAULT && listId !== LIST_IDS.LOVE) {
            const list = (await db.getAllUserList()).find(item => item.id === listId)
            if (!list || list.source || list.sourceListId) break
          }
          const matching = ids.filter((id, i) => {
            const track = result.tracks[i]
            return track?.id === id && rowKey(track) === rows.get(id)
          })
          if (!matching.length) continue
          await global.lx.event_list.list_music_remove(listId, matching, true, undefined, undefined, result.revision)
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('PLAYLIST_NOT_FOUND')) continue
        if (err instanceof Error && err.message.includes('PLAYLIST_STALE')) throw new Error(LIST_SYNC_CHANGED)
        throw err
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
    if (omitted.length || id !== list.id) {
      // 只有旧桌面服务端的数字普通歌单需要成员对照。文件不保存曲名或本地路径。
      const members = (this.mode === 'client' || this.mode === 'v10') && id !== list.id && !list.source && !list.sourceListId ? new Set<string>() : undefined
      this.entries.set(id, { id: list.id, omitted, members })
    } else this.entries.delete(id)
  }

  private songs(id: string, songs: Song[]) {
    id = storedId(id)
    let layouts = this.layouts.get(id)
    const members = this.entries.get(id)?.members
    const shared = new Map<string, Layout>()
    for (const song of songs) {
      members?.add(toMD5(storedId(song.id)))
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
      this.sourceDeletions(list.id, list.sourceSyncState)
      this.songs(list.id, list.list)
    }
  }

  private sourceDeletions(listId: string, state?: LX.List.SourceListSyncState | null) {
    if (this.mode !== 'client') return
    const entry = this.entries.get(storedId(listId))
    if (typeof entry?.id !== 'number') return
    entry.deleted = isSourceListSyncState(state, state?.source, state?.sourceListId)
      ? new Set(state.localRemovedIds.map(id => toMD5(id)))
      : undefined
  }

  // 旧端的热缓存按 JS 严格相等查找成员。删除或移动时要发回它原先使用的数字键。
  outgoing(message: LX.Sync.List.ActionList, coldServer = false): LX.Sync.List.ActionList {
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
      case 'list_music_remove': {
        const keys = ids(data.listId, data.ids)
        // v0.0.12 在线淘汰热缓存不会通知客户端。仅普通删除同时匹配同一行的两种键。
        if (coldServer && !message.sourceEdits?.length) {
          for (const id of data.ids) if (typeof member(data.listId, id) === 'number') keys.push(id)
        }
        return { ...message, action, data: { ...data, listId: list(data.listId), ids: keys } }
      }
      case 'list_music_update_position': return { ...message, action, data: { ...data, listId: list(data.listId), ids: ids(data.listId, data.ids) } }
      default: return message
    }
  }

  private remove(listId: string, ids: string[]) {
    const id = storedId(listId)
    const members = this.entries.get(id)?.members
    if (members) for (const key of ids) members.delete(toMD5(storedId(key)))
    const layouts = this.layouts.get(id)
    if (!layouts) return
    for (const key of ids) layouts.delete(storedId(key))
    if (!layouts.size) this.layouts.delete(id)
  }

  apply({ action, data, sourceEdits }: LX.Sync.List.ActionList, readsDirectoryOnMove: boolean) {
    for (const edit of sourceEdits ?? []) {
      const entry = this.entries.get(storedId(edit.listId))
      if (this.mode !== 'client' || typeof entry?.id !== 'number') continue
      const deleted = entry.deleted ??= new Set()
      for (const id of edit.addedIds) deleted.delete(toMD5(storedId(id)))
      for (const id of edit.removedIds) deleted.add(toMD5(storedId(id)))
    }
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
        this.sourceDeletions(data.listId, data.sourceSyncState)
        this.entries.get(storedId(data.listId))?.members?.clear()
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
          else {
            this.entries.get(storedId(id))?.members?.clear()
            this.layouts.delete(storedId(id))
          }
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
  if (!format) peers.set(socket, format = new LegacyFormat('server'))
  return format
}
export const rememberLegacyPeer = (socket: LX.Sync.Server.Socket, data?: LX.Sync.List.ListData) => {
  if (data) legacyPeerFormat(socket)?.replace(data)
  else peers.delete(socket)
}

// 按配对保存数字别名和成员指纹。只有待重放的来源重新加入需要暂存歌曲，确认后清除。
const files = new WeakMap<LegacyFormat, { file: string, saved?: string }>()
let pending = Promise.resolve()
export const setLegacyFormat = async(socket: LX.Sync.Client.Socket, enabled: boolean) => {
  formats.delete(socket)
  if (!enabled) return
  const format = new LegacyFormat(socket.sourceListSync ? 'client' : 'v10')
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

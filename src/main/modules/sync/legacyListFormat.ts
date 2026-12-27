import { storedId } from '@common/utils/playlistId'
import { LIST_IDS } from '@common/constants'

type Song = LX.Music.MusicInfo
type Layout = Array<keyof Song>
const keys: Layout = ['id', 'name', 'singer', 'source', 'interval', 'meta']
const nullable = ['source', 'sourceListId', 'locationUpdateTime'] as const

// v0.0.11/12 按热缓存键序确认。只记连接内有差异的格式，绝不保留或回放歌曲内容和摘要。
export class LegacyFormat {
  private readonly entries = new Map<string, { id: string, omitted: Array<typeof nullable[number]> }>()
  private readonly layouts = new Map<string, Map<string, { id: string, fields: Layout }>>()

  get needed() {
    return this.entries.size > 0 || this.layouts.size > 0
  }

  private directory(list: LX.List.UserListInfo) {
    const omitted = nullable.filter(key => list[key] === undefined)
    const id = storedId(list.id)
    if (omitted.length || id !== list.id) this.entries.set(id, { id: list.id, omitted })
    else this.entries.delete(id)
  }

  private songs(id: string, songs: Song[]) {
    id = storedId(id)
    let layouts = this.layouts.get(id)
    const shared = new Map<string, Layout>()
    for (const song of songs) {
      const fields = Object.keys(song).filter((key): key is keyof Song => keys.includes(key as keyof Song))
      const key = storedId(song.id)
      if (key === song.id && fields.length === keys.length && fields.every((key, index) => keys[index] === key)) continue
      if (!layouts) this.layouts.set(id, layouts = new Map())
      const order = fields.join(',')
      if (!shared.has(order)) shared.set(order, fields)
      layouts.set(key, { id: song.id, fields: shared.get(order)! })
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

export const setLegacyFormat = (socket: LX.Sync.Client.Socket, enabled: boolean) => {
  if (enabled) formats.set(socket, new LegacyFormat())
  else formats.delete(socket)
}

export const legacyFormat = (socket: LX.Sync.Client.Socket) => formats.get(socket)

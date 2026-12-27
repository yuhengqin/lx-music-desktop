import { PLAYER_EVENT_NAME } from '@common/ipcNames'
import { rendererInvoke } from '@common/rendererIpc'

type InFlight = Map<string, Promise<unknown>>
const reads = new Map<string, InFlight>()

export const invalidatePlaylistReads = (ids?: Iterable<string>) => {
  if (!ids) reads.clear()
  else for (const id of ids) reads.delete(id)
}

export const isStalePlaylistError = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('PLAYLIST_STALE')

// 失效时摘掉整组请求。旧请求的 finally 不得移除新版本的同名读取。
export const readPlaylistOnce = async<T>(listId: string, key: string, run: () => Promise<T>): Promise<T> => {
  let group = reads.get(listId)
  if (!group) reads.set(listId, group = new Map())
  const pending = group.get(key)
  if (pending) return pending as Promise<T>
  const current = group
  const task = run().then(result => {
    if (reads.get(listId) !== current) throw new Error('PLAYLIST_STALE')
    return result
  })
  current.set(key, task)
  try {
    return await task
  } finally {
    current.delete(key)
    if (!current.size && reads.get(listId) === current) reads.delete(listId)
  }
}

const validCandidate = ({ status, track, index, total }: LX.Playlist.Success<'candidate'>) => {
  if (!Number.isSafeInteger(total) || total < 0) return false
  if (status === 'found') return !!track?.id && Number.isSafeInteger(index) && index >= 0 && index < total
  return track === null && index === -1 &&
    (status === 'all_blocked' || (total > 0 && (status === 'end' || status === 'anchor_missing')))
}

export const queryPlaylist = async<Q extends LX.Playlist.Query>(request: Q): Promise<LX.Playlist.Success<Q['type']>> => {
  const result = await readPlaylistOnce(request.listId, JSON.stringify(request),
    async() => rendererInvoke<LX.Playlist.Query, LX.Playlist.Result>(PLAYER_EVENT_NAME.list_query, request))
  if (request.revision != null && request.revision !== result.revision) throw new Error('PLAYLIST_STALE')
  if (result.type !== request.type || !result.revision || (result.type === 'candidate' && !validCandidate(result))) {
    throw new Error('Invalid playlist response')
  }
  return result as LX.Playlist.Success<Q['type']>
}

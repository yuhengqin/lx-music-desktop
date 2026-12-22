/** 合并两端的歌曲，在有共同快照时尊重任一端对快照歌曲的删除。 */
export const mergeMusicLists = <T extends { id: string | number }>(
  sourceList: T[],
  targetList: T[],
  snapshotIds: Iterable<T['id']> | undefined,
  addMusicLocationType: LX.AddMusicLocationType,
): T[] => {
  const removedIds = new Set<T['id']>()
  if (snapshotIds) {
    const sourceIds = new Set(sourceList.map(music => music.id))
    const targetIds = new Set(targetList.map(music => music.id))
    for (const id of snapshotIds) {
      if (!sourceIds.has(id) || !targetIds.has(id)) removedIds.add(id)
    }
  }

  // 相同 ID 优先保留 sourceList 中的歌曲及其位置，与设备同步原有规则一致。
  const top = addMusicLocationType === 'top'
  const list = top ? [...targetList, ...sourceList].reverse() : [...sourceList, ...targetList]
  const seen = new Set<T['id']>()
  const result = list.filter(music => {
    if (seen.has(music.id) || removedIds.has(music.id)) return false
    seen.add(music.id)
    return true
  })
  return top ? result.reverse() : result
}

export const isSourceListSyncState = (state: unknown, source: LX.OnlineSource | undefined, sourceListId: string | undefined): state is LX.List.SourceListSyncState => {
  if (!source || !sourceListId || !state || typeof state !== 'object') return false
  const info = state as Partial<LX.List.SourceListSyncState>
  return info.source === source && info.sourceListId === sourceListId &&
    typeof info.updatedAt === 'number' && Number.isFinite(info.updatedAt) && info.updatedAt > 0 &&
    typeof info.preserveLocalOrder === 'boolean' &&
    [info.remoteIds, info.appliedIds, info.localAddedIds, info.localRemovedIds]
      .every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string'))
}

const hasLocalOrderChange = (previousIds: string[], localIds: string[], location: LX.AddMusicLocationType) => {
  const localSet = new Set(localIds)
  const previousSet = new Set(previousIds)
  const remaining = previousIds.filter(id => localSet.has(id))
  const additions = localIds.filter(id => !previousSet.has(id))
  const expected = location === 'top' ? [...additions, ...remaining] : [...remaining, ...additions]
  return localIds.some((id, index) => id !== expected[index])
}

/** 来源列表单向更新，保留用户对本地副本的修改意图。 */
export const mergeSourceList = <T extends { id: string }>(
  localList: T[],
  remoteList: T[],
  snapshot: LX.List.SourceListSnapshot | undefined,
  mode: LX.List.SourceListUpdateMode,
  location: LX.AddMusicLocationType,
): { musicInfos: T[], snapshot: LX.List.SourceListSnapshot } => {
  remoteList = mergeMusicLists([], remoteList, undefined, 'bottom')
  const remoteIds = remoteList.map(music => music.id)
  if (mode === 'overwrite') {
    return {
      musicInfos: remoteList,
      snapshot: { remoteIds, appliedIds: [...remoteIds], localAddedIds: [], localRemovedIds: [], preserveLocalOrder: false },
    }
  }

  const localIds = localList.map(music => music.id)
  const remoteSet = new Set(remoteIds)
  const localSet = new Set(localIds)
  const localAddedIds = new Set(snapshot?.localAddedIds ?? localIds.filter(id => !remoteSet.has(id)))
  const localRemovedIds = new Set(snapshot?.localRemovedIds)

  if (snapshot) {
    const appliedSet = new Set(snapshot.appliedIds)
    for (const id of localIds) {
      if (appliedSet.has(id)) continue
      localAddedIds.add(id)
      localRemovedIds.delete(id)
    }
    for (const id of snapshot.appliedIds) {
      if (localSet.has(id)) continue
      localAddedIds.delete(id)
      localRemovedIds.add(id)
    }
  }

  // 历史歌单没有上次来源快照，首次合并保留本地歌曲与顺序。
  const preserveLocalOrder = snapshot
    ? snapshot.preserveLocalOrder || hasLocalOrderChange(snapshot.appliedIds, localIds, location)
    : localIds.length > 0
  const eligibleRemote = remoteList.filter(music => !localRemovedIds.has(music.id))
  const baseline = snapshot?.remoteIds.filter(id => !localAddedIds.has(id))
  let musicInfos = mergeMusicLists(localList, eligibleRemote, baseline, location)

  if (!preserveLocalOrder) {
    const byId = new Map(musicInfos.map(music => [music.id, music]))
    const orderedRemote = remoteIds.filter(id => byId.has(id)).map(id => byId.get(id)!)
    const localOnly = musicInfos.filter(music => !remoteSet.has(music.id))
    musicInfos = mergeMusicLists(orderedRemote, localOnly, undefined, location)
  }

  return {
    musicInfos,
    snapshot: {
      remoteIds,
      appliedIds: musicInfos.map(music => music.id),
      localAddedIds: [...localAddedIds],
      localRemovedIds: [...localRemovedIds],
      preserveLocalOrder,
    },
  }
}

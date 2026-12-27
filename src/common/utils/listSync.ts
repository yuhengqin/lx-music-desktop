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
  if (!(info.source === source && info.sourceListId === sourceListId &&
    typeof info.updatedAt === 'number' && Number.isFinite(info.updatedAt) && info.updatedAt > 0 &&
    typeof info.preserveLocalOrder === 'boolean' &&
    (info.hasRemoteSnapshot === undefined || typeof info.hasRemoteSnapshot === 'boolean') &&
    (info.resetId === undefined || typeof info.resetId === 'string') &&
    [info.remoteIds, info.appliedIds, info.localAddedIds, info.localRemovedIds]
      .every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string') && new Set(ids).size === ids.length))) return false
  const applied = new Set(info.appliedIds)
  return info.localAddedIds!.every(id => applied.has(id)) && info.localRemovedIds!.every(id => !applied.has(id))
}

/** 恢复备份是一次明确的状态重置，旧备份没有来源观测时仍可保留它的本地歌曲。 */
export const restoreSourceListState = (source: LX.OnlineSource | undefined, sourceListId: string | undefined, ids: string[], state: unknown, resetId: string): LX.List.SourceListSyncState | null => {
  if (!source || !sourceListId) return null
  if (isSourceListSyncState(state, source, sourceListId)) return { ...state, resetId }
  return {
    source,
    sourceListId,
    updatedAt: 1,
    resetId,
    hasRemoteSnapshot: false,
    remoteIds: [],
    appliedIds: ids,
    localAddedIds: [],
    localRemovedIds: [],
    preserveLocalOrder: ids.length > 0,
  }
}

// 构建列表信息对象，用于统一字段位置顺序
export const buildUserListInfoFull = ({ id, name, source, sourceListId, list, locationUpdateTime, sourceSyncState }: LX.List.UserListInfoFull) => {
  return {
    id,
    name,
    source,
    sourceListId,
    locationUpdateTime,
    list,
    ...(sourceSyncState !== undefined
      ? {
          sourceSyncState: isSourceListSyncState(sourceSyncState, source, sourceListId) ? {
            source: sourceSyncState.source,
            sourceListId: sourceSyncState.sourceListId,
            updatedAt: sourceSyncState.updatedAt,
            remoteIds: sourceSyncState.remoteIds,
            appliedIds: sourceSyncState.appliedIds,
            localAddedIds: [...sourceSyncState.localAddedIds].sort(),
            localRemovedIds: [...sourceSyncState.localRemovedIds].sort(),
            preserveLocalOrder: sourceSyncState.preserveLocalOrder,
            ...(sourceSyncState.hasRemoteSnapshot === false ? { hasRemoteSnapshot: false } : {}),
            ...(sourceSyncState.resetId ? { resetId: sourceSyncState.resetId } : {}),
          } : null,
        }
      : {}),
  }
}

const hasLocalOrderChange = (previousIds: string[], localIds: string[], location: LX.AddMusicLocationType) => {
  const localSet = new Set(localIds)
  const previousSet = new Set(previousIds)
  const remaining = previousIds.filter(id => localSet.has(id))
  const additions = localIds.filter(id => !previousSet.has(id))
  const expected = location === 'top' ? [...additions, ...remaining] : [...remaining, ...additions]
  return localIds.some((id, index) => id !== expected[index])
}

/** 及时记录两次来源更新之间的本地操作，避免删除再加入等净变化为零的操作丢失意图。 */
export const accountSourceListEdits = <T extends LX.List.SourceListSnapshot>(snapshot: T, localIds: string[], location: LX.AddMusicLocationType, preserveOrder = false): T => {
  const localSet = new Set(localIds)
  const appliedSet = new Set(snapshot.appliedIds)
  const localAddedIds = new Set(snapshot.localAddedIds)
  const localRemovedIds = new Set(snapshot.localRemovedIds)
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
  return {
    ...snapshot,
    appliedIds: localIds,
    localAddedIds: [...localAddedIds].sort(),
    localRemovedIds: [...localRemovedIds].sort(),
    preserveLocalOrder: snapshot.preserveLocalOrder || preserveOrder || hasLocalOrderChange(snapshot.appliedIds, localIds, location),
  }
}

/** 已核实编辑前顺序，且只在首尾加入或删除。实际增删的 ID 已去重，必不在同向意图中。 */
export const accountSourceListDelta = (state: LX.List.SourceListSyncState, appliedIds: string[], action: 'add' | 'remove', ids: string[]): LX.List.SourceListSyncState => {
  const changed = new Set(ids)
  return {
    ...state,
    appliedIds,
    localAddedIds: action === 'add' ? state.localAddedIds.concat(ids).sort() : state.localAddedIds.filter(id => !changed.has(id)),
    localRemovedIds: action === 'remove' ? state.localRemovedIds.concat(ids).sort() : state.localRemovedIds.filter(id => !changed.has(id)),
  }
}

// 旧歌单在首次更新前也可能已有手动编辑记录，但还没有在线歌单的快照。
export const hasSourceListSnapshot = (state?: LX.List.SourceListSnapshot) => !!state && state.hasRemoteSnapshot !== false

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
  if (snapshot) snapshot = accountSourceListEdits(snapshot, localIds, location)
  const knownRemote = hasSourceListSnapshot(snapshot)
  const localAddedIds = new Set(snapshot?.localAddedIds)
  if (!knownRemote) for (const id of localIds) if (!remoteSet.has(id)) localAddedIds.add(id)
  const localRemovedIds = new Set(snapshot?.localRemovedIds)

  // 历史歌单没有上次来源快照，首次合并保留本地歌曲与顺序。
  const preserveLocalOrder = !!snapshot?.preserveLocalOrder || (!knownRemote && localIds.length > 0)
  const eligibleRemote = remoteList.filter(music => !localRemovedIds.has(music.id))
  const baseline = snapshot && knownRemote ? snapshot.remoteIds.filter(id => !localAddedIds.has(id)) : undefined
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
      localAddedIds: [...localAddedIds].sort(),
      localRemovedIds: [...localRemovedIds].sort(),
      preserveLocalOrder,
      ...(snapshot?.resetId ? { resetId: snapshot.resetId } : {}),
    },
  }
}

interface SourceReplica<T> { musicInfos: T[], sourceSyncState?: LX.List.SourceListSyncState | null }
type Intent = 'add' | 'remove' | undefined

const mergeIntent = (local: Intent, remote: Intent, base: Intent): Intent => {
  if (local === remote || remote === base) return local
  if (local === base) return remote
  // 两端都修改了同一首歌曲时，明确删除优先。
  return local === 'remove' || remote === 'remove' ? 'remove' : 'add'
}

const getIntents = (state?: LX.List.SourceListSnapshot) => {
  const intents = new Map<string, Intent>()
  for (const id of state?.localAddedIds ?? []) intents.set(id, 'add')
  for (const id of state?.localRemovedIds ?? []) intents.set(id, 'remove')
  return intents
}

const sameIds = (first: string[], second: string[]) => first.length === second.length && first.every((id, index) => id === second[index])
const changedOrder = (baseIds: string[], ids: string[]) => {
  const baseSet = new Set(baseIds)
  const set = new Set(ids)
  return !sameIds(baseIds.filter(id => set.has(id)), ids.filter(id => baseSet.has(id)))
}

/** 旧设备收到来源增删事件后没有更新来源快照，不能把这些已知变化再次记作手动编辑。 */
const accountReplicaEdits = (state: LX.List.SourceListSyncState | undefined, ids: string[], other: LX.List.SourceListSyncState | undefined, location: LX.AddMusicLocationType) => {
  if (!state) return
  const result = accountSourceListEdits(state, ids, location)
  if (!other || state.hasRemoteSnapshot === false || other.hasRemoteSnapshot === false || other.updatedAt < state.updatedAt || sameIds(state.remoteIds, other.remoteIds)) return result
  const previousRemote = new Set(state.remoteIds)
  const latestRemote = new Set(other.remoteIds)
  const recordedAdds = new Set(state.localAddedIds)
  const recordedRemovals = new Set(state.localRemovedIds)
  return {
    ...result,
    localAddedIds: result.localAddedIds.filter(id => recordedAdds.has(id) || previousRemote.has(id) || !latestRemote.has(id)),
    localRemovedIds: result.localRemovedIds.filter(id => recordedRemovals.has(id) || !previousRemote.has(id) || latestRemote.has(id)),
  }
}

/** 两个设备的数据以共同快照为依据，来源观测与用户的加入、删除意图分别合并。 */
export const mergeSourceListReplicas = <T extends { id: string }>(
  first: SourceReplica<T>,
  second: SourceReplica<T>,
  base: LX.List.SourceListMergeBase | undefined,
  location: LX.AddMusicLocationType,
  inferLegacyEdits = true,
): SourceReplica<T> => {
  const firstIds = first.musicInfos.map(music => music.id)
  const secondIds = second.musicInfos.map(music => music.id)
  const baseState = base?.state
  const firstState = first.sourceSyncState ?? (inferLegacyEdits ? baseState : undefined)
  const secondState = second.sourceSyncState ?? (inferLegacyEdits ? baseState : undefined)
  const local = accountReplicaEdits(firstState, firstIds, secondState, location)
  const remote = accountReplicaEdits(secondState, secondIds, firstState, location)
  if (!local && !remote) return { musicInfos: mergeMusicLists(first.musicInfos, second.musicInfos, base?.ids, location) }

  // 同一来源以最新的有效观测为准。历史歌单的本地编辑不能成为来源观测。
  const localKnown = local && local.hasRemoteSnapshot !== false
  const remoteKnown = remote && remote.hasRemoteSnapshot !== false
  const localReset = !!local?.resetId && local.resetId !== baseState?.resetId
  const remoteReset = !!remote?.resetId && remote.resetId !== baseState?.resetId
  let observation = local ?? remote!
  if (remoteKnown) {
    const localChanged = localKnown && (!baseState || local.updatedAt !== baseState.updatedAt || !sameIds(local.remoteIds, baseState.remoteIds))
    const remoteChanged = !baseState || remote.updatedAt !== baseState.updatedAt || !sameIds(remote.remoteIds, baseState.remoteIds)
    if (!localKnown || (remoteChanged && !localChanged) || (remoteChanged === localChanged && remote.updatedAt > local.updatedAt)) observation = remote
  }
  // 历史备份的明确恢复应清除另一设备尚未更新的旧来源观测。
  if (baseState) {
    if (localReset && !localKnown && remoteKnown && !remoteReset && remote.updatedAt === baseState.updatedAt && sameIds(remote.remoteIds, baseState.remoteIds)) observation = local
    if (remoteReset && !remoteKnown && localKnown && !localReset && local.updatedAt === baseState.updatedAt && sameIds(local.remoteIds, baseState.remoteIds)) observation = remote
  }
  const known = observation.hasRemoteSnapshot !== false
  const observedIds = new Set(observation.remoteIds)
  const baseIntents = getIntents(baseState)
  const localIntents = getIntents(local)
  const remoteIntents = getIntents(remote)
  const resetId = localReset && remoteReset ? (local.updatedAt >= remote.updatedAt ? local.resetId : remote.resetId)
    : localReset ? local.resetId : remoteReset ? remote.resetId : local?.resetId ?? remote?.resetId ?? baseState?.resetId
  const baseIds = new Set(base?.ids)

  // 没有共同的来源快照时，历史副本中额外的歌曲按本地加入处理。
  if (known) {
    for (const [state, intents, ids, restored] of [[local, localIntents, firstIds, localReset], [remote, remoteIntents, secondIds, remoteReset]] as const) {
      if (state && state.hasRemoteSnapshot !== false) continue
      for (const id of ids) {
        if (observedIds.has(id) || intents.has(id) || (!restored && (localReset || remoteReset) && baseIds.has(id))) continue
        intents.set(id, 'add')
      }
    }
  }

  const allIntents = new Set([...baseIntents.keys(), ...localIntents.keys(), ...remoteIntents.keys()])
  const added = new Set<string>()
  const removed = new Set<string>()
  for (const id of allIntents) {
    const baseIntent = baseIntents.get(id)
    // 普通本地操作只会建立或改变意图，只有显式覆盖才会清除它。
    const l = localIntents.get(id) ?? (localReset ? undefined : baseIntent)
    const r = remoteIntents.get(id) ?? (remoteReset ? undefined : baseIntent)
    const intent = mergeIntent(l, r, baseIntent)
    if (intent === 'add') added.add(id)
    else if (intent === 'remove') removed.add(id)
  }

  const preserveHistoricalOrder = (state: LX.List.SourceListSyncState | undefined, ids: string[]) =>
    (!state || state.hasRemoteSnapshot === false) && ids.some(id => !(localReset || remoteReset) || !baseIds.has(id))
  const localOrder = !!local?.preserveLocalOrder || preserveHistoricalOrder(local, firstIds)
  const remoteOrder = !!remote?.preserveLocalOrder || preserveHistoricalOrder(remote, secondIds)
  const resetOrder = (localReset && !localOrder && remote?.preserveLocalOrder === baseState?.preserveLocalOrder) ||
    (remoteReset && !remoteOrder && local?.preserveLocalOrder === baseState?.preserveLocalOrder)
  const preserveLocalOrder = (localOrder || remoteOrder) && !resetOrder
  const preferSecond = preserveLocalOrder && remoteOrder &&
    (!localOrder || (!!base && !changedOrder(base.ids, firstIds) && changedOrder(base.ids, secondIds)))
  const preferred = preferSecond ? second.musicInfos : first.musicInfos
  const other = preferSecond ? first.musicInfos : second.musicInfos
  const baseline = known ? undefined : base?.ids
  let musicInfos = mergeMusicLists(preferred, other, baseline, location).filter(music => !removed.has(music.id) &&
    (!known || observedIds.has(music.id) || added.has(music.id)))
  // 显式重新加入的歌曲可能在另一台设备的来源观测中已经消失。
  const pinned = mergeMusicLists(preferred, other, undefined, location).filter(music => added.has(music.id))
  musicInfos = mergeMusicLists(musicInfos, pinned, undefined, location)
  if (known && !preserveLocalOrder) {
    const byId = new Map(musicInfos.map(music => [music.id, music]))
    const ordered = observation.remoteIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : [])
    musicInfos = mergeMusicLists(ordered, musicInfos.filter(music => !observedIds.has(music.id)), undefined, location)
  }
  const appliedIds = musicInfos.map(music => music.id)
  const appliedSet = new Set(appliedIds)
  return {
    musicInfos,
    sourceSyncState: {
      source: observation.source,
      sourceListId: observation.sourceListId,
      updatedAt: observation.updatedAt,
      remoteIds: observation.remoteIds,
      appliedIds,
      localAddedIds: [...added].filter(id => appliedSet.has(id)).sort(),
      localRemovedIds: [...removed].sort(),
      preserveLocalOrder,
      ...(known ? {} : { hasRemoteSnapshot: false }),
      ...(resetId ? { resetId } : {}),
    },
  }
}

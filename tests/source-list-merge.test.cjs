const assert = require('node:assert/strict')
const test = require('node:test')

const { mergeMusicLists, mergeSourceList } = require('@common/utils/listSync')

const songs = (...ids) => ids.map(id => ({ id }))
const ids = list => list.map(item => item.id)
const merge = (local, remote, snapshot, mode = 'merge', location = 'bottom') => {
  return mergeSourceList(songs(...local), songs(...remote), snapshot, mode, location)
}

test('设备同步保留原有的插入位置、去重和三方删除规则', () => {
  const local = songs('a', 'local', 'cloud-removed')
  const remote = [{ id: 'a', remote: true }, ...songs('remote', 'local-removed')]
  const baseline = ['a', 'cloud-removed', 'local-removed']
  assert.deepEqual(mergeMusicLists(local, remote, baseline, 'bottom'), songs('a', 'local', 'remote'))
  assert.deepEqual(mergeMusicLists(local, remote, baseline, 'top'), songs('remote', 'a', 'local'))
  assert.deepEqual(ids(mergeMusicLists(local, remote, undefined, 'bottom')), ['a', 'local', 'cloud-removed', 'remote', 'local-removed'])
})

test('三方合并保留本地新增和删除，同时同步云端新增和删除', () => {
  const initial = merge([], ['a', 'b', 'c']).snapshot
  const result = merge(['a', 'c', 'd'], ['a', 'b', 'e'], initial)
  assert.deepEqual(ids(result.musicInfos), ['a', 'e', 'd'])
  assert.deepEqual(result.snapshot.remoteIds, ['a', 'b', 'e'])
  assert.deepEqual(result.snapshot.localAddedIds, ['d'])
  assert.deepEqual(result.snapshot.localRemovedIds, ['b'])
  assert.deepEqual(merge(ids(result.musicInfos), ['a', 'b', 'e'], result.snapshot), result)
})

test('历史歌单首次合并保留全部本地歌曲和相对顺序，并建立基线', () => {
  const result = merge(['legacy', 'b', 'a'], ['a', 'b', 'new'])
  assert.deepEqual(ids(result.musicInfos), ['legacy', 'b', 'a', 'new'])
  assert.deepEqual(result.snapshot.localAddedIds, ['legacy'])
  assert.equal(result.snapshot.preserveLocalOrder, true)
  assert.deepEqual(ids(merge(ids(result.musicInfos), ['a', 'new', 'next'], result.snapshot).musicInfos), ['legacy', 'a', 'new', 'next'])
})

test('本地已经明确删除的歌曲随云端删除再添加时仍保持排除', () => {
  const initial = merge([], ['a', 'b']).snapshot
  const removed = merge(['a'], ['a', 'b'], initial)
  const cloudRemoved = merge(['a'], ['a'], removed.snapshot)
  const cloudReadded = merge(['a'], ['b', 'a'], cloudRemoved.snapshot)
  assert.deepEqual(ids(cloudReadded.musicInfos), ['a'])
  const localReadded = merge(['a', 'b'], ['a'], cloudReadded.snapshot)
  assert.deepEqual(ids(localReadded.musicInfos), ['a', 'b'])
  assert.deepEqual(localReadded.snapshot.localAddedIds, ['b'])
  assert.deepEqual(localReadded.snapshot.localRemovedIds, [])
})

test('本地新增的歌曲后来进入又退出云端歌单时仍被保留', () => {
  const initial = merge([], ['a']).snapshot
  const added = merge(['a', 'b'], ['a', 'b'], initial)
  const removedFromCloud = merge(['a', 'b'], ['a'], added.snapshot)
  assert.deepEqual(ids(removedFromCloud.musicInfos), ['a', 'b'])
  const removedLocally = merge(['a'], ['a'], removedFromCloud.snapshot)
  assert.deepEqual(removedLocally.snapshot.localAddedIds, [])
  assert.deepEqual(removedLocally.snapshot.localRemovedIds, ['b'])
})

test('未手动排序时跟随云端顺序，手动排序时保留本地相对顺序', () => {
  const initial = merge([], ['a', 'b', 'c']).snapshot
  assert.deepEqual(ids(merge(['a', 'b', 'c'], ['c', 'a', 'd'], initial).musicInfos), ['c', 'a', 'd'])
  const sorted = merge(['c', 'a', 'b'], ['a', 'b', 'c', 'd'], initial)
  assert.equal(sorted.snapshot.preserveLocalOrder, true)
  assert.deepEqual(ids(sorted.musicInfos), ['c', 'a', 'b', 'd'])
  assert.deepEqual(ids(merge(ids(sorted.musicInfos), ['d', 'b', 'c', 'a', 'e'], sorted.snapshot).musicInfos), ['c', 'a', 'b', 'd', 'e'])
  assert.deepEqual(ids(merge(['a', 'local', 'b', 'c'], ['c', 'b', 'a', 'new'], initial).musicInfos), ['a', 'local', 'b', 'c', 'new'])
  assert.deepEqual(ids(merge(['a', 'b', 'c'], ['c', 'a', 'd'], initial, 'merge', 'top').musicInfos), ['c', 'a', 'd'])
})

test('覆盖更新重置快照和本地增删、排序状态', () => {
  const initial = merge([], ['a', 'b']).snapshot
  const edited = merge(['local', 'a'], ['a', 'b'], initial)
  const overwritten = merge(ids(edited.musicInfos), ['b', 'c'], edited.snapshot, 'overwrite')
  assert.deepEqual(ids(overwritten.musicInfos), ['b', 'c'])
  assert.deepEqual(overwritten.snapshot, {
    remoteIds: ['b', 'c'], appliedIds: ['b', 'c'], localAddedIds: [], localRemovedIds: [], preserveLocalOrder: false,
  })
  const next = merge(['b', 'c'], ['c'], overwritten.snapshot)
  assert.deepEqual(ids(next.musicInfos), ['c'])
})

const { mergeSourceListReplicas, accountSourceListEdits, restoreSourceListState } = require('@common/utils/listSync')
const replica = (musicInfos, snapshot, updatedAt, extra = {}) => ({
  musicInfos,
  sourceSyncState: { ...snapshot, source: 'kw', sourceListId: '42', updatedAt, ...extra },
})
const fromSource = (current, remoteIds, updatedAt, mode = 'merge', extra) => {
  const result = mergeSourceList(current.musicInfos, songs(...remoteIds), current.sourceSyncState, mode, 'bottom')
  return replica(result.musicInfos, result.snapshot, updatedAt, extra)
}
const baseOf = value => ({ ids: ids(value.musicInfos), state: value.sourceSyncState })
const reconcile = (first, second, base) => mergeSourceListReplicas(first, second, base, 'bottom')

test('L1 旧端等长改写后先核对编辑前顺序，再记录本次置顶和删除再加入', () => {
  const original = {
    source: 'kw',
    sourceListId: '42',
    updatedAt: 100,
    resetId: 'original',
    remoteIds: ['a', 'b', 'c', 'd'],
    appliedIds: ['a', 'b', 'c', 'z'],
    localAddedIds: ['z'],
    localRemovedIds: ['d'],
    preserveLocalOrder: false,
  }
  const before = structuredClone(original)
  // 旧端调序并把 c 换成 k，歌曲数量仍相同。这里固定 v7 两次核对的每个结果。
  const steps = [
    ['top', ['b', 'a', 'z', 'k'], ['k', 'z'], ['c', 'd']],
    ['top', ['c', 'h', 'b', 'a', 'z', 'k'], ['c', 'h', 'k', 'z'], ['d']],
    ['bottom', ['c', 'h', 'b', 'a', 'z'], ['c', 'h', 'z'], ['d', 'k']],
    ['bottom', ['c', 'h', 'b', 'a', 'z', 'k'], ['c', 'h', 'k', 'z'], ['d']],
  ]
  let previous = original
  for (const [location, appliedIds, localAddedIds, localRemovedIds] of steps) {
    const saved = structuredClone(previous)
    const next = accountSourceListEdits(previous, [...appliedIds], location)
    assert.deepEqual(previous, saved)
    assert.deepEqual(next, { ...before, appliedIds, localAddedIds, localRemovedIds, preserveLocalOrder: true })
    previous = next
  }
  const result = merge(previous.appliedIds, ['d', 'b', 'new', 'b'], previous)
  assert.deepEqual(ids(result.musicInfos), ['c', 'h', 'b', 'z', 'k', 'new'])
  assert.deepEqual(result.snapshot, {
    remoteIds: ['d', 'b', 'new'],
    appliedIds: ['c', 'h', 'b', 'z', 'k', 'new'],
    localAddedIds: ['c', 'h', 'k', 'z'],
    localRemovedIds: ['d'],
    preserveLocalOrder: true,
    resetId: 'original',
  })
})

test('设备重新连接时较新的来源观测保留另一设备的手动加入和删除', () => {
  const common = fromSource({ musicInfos: [] }, ['a', 'remove'], 10)
  const edited = replica(songs('a', 'pin'), accountSourceListEdits(common.sourceSyncState, ['a', 'pin'], 'bottom'), 10)
  const first = fromSource(edited, ['a', 'pin', 'remove'], 20)
  const second = fromSource(common, ['a', 'pin', 'remove', 'new'], 30)
  const merged = reconcile(first, second, baseOf(common))
  assert.deepEqual(ids(merged.musicInfos), ['a', 'pin', 'new'])
  assert.deepEqual(merged.sourceSyncState.localAddedIds, ['pin'])
  assert.deepEqual(merged.sourceSyncState.localRemovedIds, ['remove'])
  assert.deepEqual(ids(fromSource(merged, ['a', 'new', 'remove'], 40).musicInfos), ['a', 'new', 'pin'])
})

test('歌曲相同的显式覆盖状态在设备重新连接时也清除旧排除意图', () => {
  const initial = fromSource({ musicInfos: [] }, ['a', 'b'], 10)
  const edited = replica(songs('a'), accountSourceListEdits(initial.sourceSyncState, ['a'], 'bottom'), 10)
  const common = fromSource(edited, ['a'], 20)
  const reset = fromSource(common, ['a'], 30, 'overwrite', { resetId: 'reset-1' })
  const additional = replica(songs('a', 'local'), accountSourceListEdits(common.sourceSyncState, ['a', 'local'], 'bottom'), 20)
  for (const [first, second] of [[reset, additional], [additional, reset]]) {
    const merged = reconcile(first, second, baseOf(common))
    assert.equal(merged.sourceSyncState.resetId, 'reset-1')
    assert.deepEqual(merged.sourceSyncState.localRemovedIds, [])
    assert.deepEqual(merged.sourceSyncState.localAddedIds, ['local'])
    assert.deepEqual(ids(fromSource(merged, ['a', 'b'], 40).musicInfos), ['a', 'b', 'local'])
  }
})

test('没有来源快照的旧设备保留未知歌曲与本地相对顺序', () => {
  const historical = { musicInfos: songs('legacy', 'a') }
  const updated = fromSource({ musicInfos: [] }, ['a', 'new'], 10)
  const merged = reconcile(historical, updated)
  assert.deepEqual(ids(merged.musicInfos), ['legacy', 'a', 'new'])
  assert.deepEqual(merged.sourceSyncState.localAddedIds, ['legacy'])
  assert.deepEqual(ids(fromSource(merged, ['new'], 20).musicInfos), ['legacy', 'new'])
})

test('覆盖历史歌单只移除覆盖时已知的歌曲，保留另一设备并发加入的歌曲', () => {
  const before = { musicInfos: songs('legacy', 'old') }
  const concurrent = { musicInfos: songs('legacy', 'old', 'added') }
  const overwritten = fromSource(before, ['cloud'], 20, 'overwrite', { resetId: 'reset-2' })
  const merged = mergeSourceListReplicas(concurrent, overwritten, baseOf(before), 'bottom', false)
  assert.deepEqual(new Set(ids(merged.musicInfos)), new Set(['cloud', 'added']))
  assert.deepEqual(merged.sourceSyncState.localAddedIds, ['added'])
})

test('离线恢复历史备份后重新连接不继承过期的来源观测', () => {
  const initial = fromSource({ musicInfos: [] }, ['a', 'b'], 10)
  const common = replica(songs('a'), accountSourceListEdits(initial.sourceSyncState, ['a'], 'bottom'), 10)
  const restored = {
    musicInfos: songs('a', 'b'),
    sourceSyncState: restoreSourceListState('kw', '42', ['a', 'b'], undefined, 'restored-backup'),
  }
  const merged = reconcile(restored, common, baseOf(common))
  assert.equal(merged.sourceSyncState.hasRemoteSnapshot, false)
  assert.deepEqual(merged.sourceSyncState.localRemovedIds, [])
  assert.deepEqual(ids(merged.musicInfos), ['a', 'b'])
  assert.deepEqual(ids(fromSource(merged, ['b', 'new'], 20).musicInfos), ['a', 'b', 'new'])
})

test('旧端重连时已知来源增删不会被误认成手动加入或排除', () => {
  const common = fromSource({ musicInfos: [] }, ['a', 'b', 'c'], 10)
  const cloud = fromSource(common, ['a', 'c', 'cloud'], 20)
  const modern = replica(songs('a', 'cloud', 'modern'), accountSourceListEdits(cloud.sourceSyncState, ['a', 'cloud', 'modern'], 'bottom'), 20)
  for (const oldState of [undefined, common.sourceSyncState]) {
    const old = { musicInfos: songs('cloud', 'legacy'), sourceSyncState: oldState }
    const merged = reconcile(modern, old, baseOf(common))
    assert.deepEqual(merged.sourceSyncState.localAddedIds, ['legacy', 'modern'])
    assert.deepEqual(merged.sourceSyncState.localRemovedIds, ['a', 'c'])
    assert.deepEqual(ids(fromSource(merged, ['a', 'b', 'c', 'new'], 30).musicInfos), ['b', 'new', 'modern', 'legacy'])
  }
})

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

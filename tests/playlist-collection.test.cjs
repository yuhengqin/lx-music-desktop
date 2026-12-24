const assert = require('node:assert/strict')
const test = require('node:test')
const { createHash } = require('node:crypto')
const { hasSourceListSnapshot, mergeSourceList } = require('@common/utils/listSync')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const toMD5 = value => createHash('md5').update(value).digest('hex')
const userLists = require('vue').reactive([])
const songsByList = new Map()
const snapshots = new Map()
const confirms = []
const collectionNotice = { value: undefined }
const firstMergeTips = []
const alerts = []
const fetches = []
const updateTimes = []
const modes = []
let confirmUpdate
let loadSongs
let saveSongs

const dialog = async message => { alerts.push(message) }
dialog.choose = async ({ dialogLabel, message, alternateButtonText, confirmButtonText, alternateDescription, confirmDescription }) => {
  assert.equal(alternateButtonText, 'lists__sync_overwrite')
  assert.equal(confirmButtonText, 'lists__sync_merge')
  const prefix = dialogLabel.startsWith('leaderboard__') ? 'leaderboard' : 'lists'
  assert.equal(alternateDescription, `${prefix}__sync_overwrite_tip`)
  assert.equal(confirmDescription, `${prefix}__sync_merge_tip`)
  confirms.push(dialogLabel)
  firstMergeTips.push(message.includes(`${prefix}__sync_first_merge_tip`))
  return confirmUpdate
}
global.window = { i18n: { t: (key, params) => params ? `${key}:${params.name}` : key } }
stub('@renderer/plugins/Dialog', { dialog })
stub('@renderer/store/list/state', { userLists, tempListMeta: {}, collectionNotice })
stub('@renderer/store/list/action', {
  async createUserList({ list = [], ...info }) {
    if (userLists.some(item => item.id === info.id)) throw new Error('UNIQUE constraint failed: my_list.id')
    userLists.push(info)
    songsByList.set(info.id, list)
  },
  async isLegacySourceList(id) {
    return !hasSourceListSnapshot(snapshots.get(id)) && !!songsByList.get(id)?.length
  },
  async getSourceListData(id) {
    return { musicInfos: songsByList.get(id).map(songId => ({ id: songId })) }
  },
  async uncollectSourceList() { throw new Error('unexpected uncollect') },
  async updateSourceListMusics({ listId, musicInfos, mode }) {
    modes.push(mode)
    const result = mergeSourceList(
      (songsByList.get(listId) ?? []).map(id => ({ id })),
      musicInfos.map(id => ({ id })),
      snapshots.get(listId), mode, 'bottom',
    )
    await saveSongs(listId, result.musicInfos.map(song => song.id))
    snapshots.set(listId, result.snapshot)
    return Date.now()
  },
  setFetchingListStatus() {},
  setUpdateTime() {},
})
stub('@renderer/utils/data', {
  async setListUpdateTime(id) { updateTimes.push(id) },
})
stub('@renderer/store/songList/action', {
  async getListDetailAll(id, source, refresh = false, requireComplete = false) {
    assert.equal(requireComplete, true)
    fetches.push(['songlist', source, id, refresh])
    return loadSongs(id, source, refresh)
  },
})
stub('@renderer/store/leaderboard/action', {
  async getListDetailAll(id, refresh = false, requireComplete = false) {
    assert.equal(requireComplete, true)
    fetches.push(['board', id, refresh])
    return loadSongs(id, undefined, refresh)
  },
})
stub('@renderer/core/player/listPlayback', {})
stub('@renderer/utils', { toMD5 })

const collect = require('@renderer/views/songList/Detail/action').addSongListDetail
const collectBoard = require('@renderer/views/Leaderboard/action').addSongListDetail
const { findCollectedSourceList, isCollectingSourceList } = require('@renderer/store/list/collectSourceList')
const { default: syncSourceList, promptSyncSourceList, promptUncollectSourceList } = require('@renderer/store/list/syncSourceList')

test.beforeEach(() => {
  userLists.length = confirms.length = firstMergeTips.length = alerts.length = fetches.length = updateTimes.length = modes.length = 0
  songsByList.clear()
  snapshots.clear()
  collectionNotice.value = undefined
  confirmUpdate = false
  loadSongs = async (_, __, refresh) => [refresh ? 'updated-song' : 'original-song']
  saveSongs = async (id, list) => { songsByList.set(id, list) }
})

test('重复收藏已有歌单时确认更新，取消保留原列表和歌曲', async () => {
  const created = await collect('42', 'kw', '收藏歌单')
  const id = `kw_${toMD5('kw__42')}`
  assert.deepEqual(userLists, [{ name: '收藏歌单', id, source: 'kw', sourceListId: '42' }])
  assert.equal(created, userLists[0])

  assert.equal(await collect('42', 'kw', '在线名称变化'), undefined)
  assert.deepEqual(confirms, ['lists__sync_confirm_tip:收藏歌单'])
  assert.deepEqual(firstMergeTips, [false])
  assert.deepEqual(songsByList.get(id), ['original-song'])
  assert.equal(fetches.length, 1)

  confirmUpdate = true
  assert.equal(await collect('42', 'kw', '在线名称变化'), undefined)
  assert.equal(userLists.length, 1)
  assert.equal(userLists[0].name, '收藏歌单')
  assert.deepEqual(fetches.at(-1), ['songlist', 'kw', '42', true])
  assert.deepEqual(songsByList.get(id), ['updated-song'])
  assert.deepEqual(updateTimes, [id, id])
})

test('旧歌单取消或更新失败后仍提示，首次合并或覆盖成功后不再提示', async t => {
  t.mock.method(console, 'warn', () => {})
  const list = { name: '历史歌单', id: 'kw__42', source: 'kw', sourceListId: '42' }
  userLists.push(list)
  songsByList.set(list.id, ['legacy'])
  await collect('42', 'kw', '歌单')
  assert.equal(fetches.length, 0)
  confirmUpdate = true
  loadSongs = async () => { throw new Error('offline') }
  await promptSyncSourceList(list)
  assert.deepEqual(alerts, ['refresh__failed'])
  loadSongs = async () => ['new']
  await promptSyncSourceList(list)
  confirmUpdate = false
  await collect('42', 'kw', '歌单')
  assert.deepEqual(firstMergeTips, [true, true, true, false])

  snapshots.delete(list.id)
  confirmUpdate = 'alternate'
  await promptSyncSourceList(list)
  confirmUpdate = false
  await promptSyncSourceList(list)
  assert.deepEqual(firstMergeTips.slice(-2), [true, false])
})

test('等待旧歌单状态时若列表已被替换，不为旧列表弹窗', async () => {
  const list = { name: '旧歌单', id: 'kw__42', source: 'kw', sourceListId: '42' }
  userLists.push(list)
  const pending = promptSyncSourceList(list)
  userLists.splice(0, 1, { ...list, name: '新歌单' })
  await pending
  assert.deepEqual(confirms, [])
})

test('取消收藏待确认时阻止重复操作，列表被替换后不提交旧确认', async t => {
  const list = await collect('42', 'kw', '本地歌单')
  const choose = t.mock.method(dialog, 'choose', async options => {
    assert.equal(options.dialogLabel, 'lists__uncollect_confirm:本地歌单')
    assert.equal(options.confirmButtonText, 'lists__uncollect_keep')
    userLists.splice(0, 1, { ...list })
    return 'alternate'
  })
  const commit = t.mock.method(require('@renderer/store/list/action'), 'uncollectSourceList', async () => true)
  await Promise.all([promptUncollectSourceList(list), promptUncollectSourceList(list), promptSyncSourceList(list)])
  assert.equal(choose.mock.callCount(), 1)
  assert.equal(commit.mock.callCount(), 0)
  assert.equal(collectionNotice.value, undefined)
  assert.deepEqual(alerts, ['lists__uncollect_changed'])
  assert.ok(findCollectedSourceList('kw', '42'))
})

test('取消收藏写入失败或内容过期时保留原收藏，不提示成功并允许重试', async t => {
  t.mock.method(console, 'warn', () => {})
  const list = await collect('42', 'kw', '本地歌单')
  t.mock.method(dialog, 'choose', async () => 'alternate')
  const save = t.mock.method(require('@renderer/store/list/action'), 'uncollectSourceList', async () => false)
  save.mock.mockImplementationOnce(async () => { throw new Error('write failed') })
  await promptUncollectSourceList(list)
  await promptUncollectSourceList(list)
  assert.equal(save.mock.callCount(), 2)
  assert.deepEqual(save.mock.calls[1].arguments[0], {
    listId: list.id, source: 'kw', sourceListId: '42', name: list.name, mode: 'remove', expectedMusicIds: ['original-song'],
  })
  assert.deepEqual(alerts, ['lists__uncollect_failed', 'lists__uncollect_changed'])
  assert.equal(collectionNotice.value, undefined)
  assert.equal(findCollectedSourceList('kw', '42'), list)
  assert.deepEqual(songsByList.get(list.id), ['original-song'])
})

test('按来源和原始歌单 ID 匹配，兼容旧版本的本地 ID', async () => {
  userLists.push(
    { name: '其它平台', id: 'tx__42', source: 'tx', sourceListId: '42' },
    { name: '历史歌单', id: 'kw__42', source: 'kw', sourceListId: '42' },
  )
  confirmUpdate = true
  await collect('42', 'kw', '歌单')
  assert.deepEqual(confirms, ['lists__sync_confirm_tip:历史歌单'])
  assert.equal(findCollectedSourceList('kw', '42'), userLists[1])
  assert.equal(findCollectedSourceList('wy', '42'), undefined)
  assert.deepEqual(songsByList.get('kw__42'), ['updated-song'])
  assert.equal(songsByList.has('tx__42'), false)
  await collect('42', 'wy', '新平台歌单')
  assert.equal(userLists.length, 3)
  assert.equal(userLists.at(-1).source, 'wy')
})

test('酷我普通歌单的浏览和搜索编号共用收藏状态，专辑、其他列表和平台独立', async () => {
  const first = collect('digest-8__42', 'kw', '浏览歌单')
  assert.equal(isCollectingSourceList('kw', '42'), true)
  const [created, duplicate] = await Promise.all([first, collect('42', 'kw', '搜索歌单')])
  assert.equal(duplicate, undefined)
  assert.equal(findCollectedSourceList('kw', '42'), created)
  assert.equal(findCollectedSourceList('kw', 'digest-5__42'), undefined)
  assert.equal(findCollectedSourceList('kw', 'digest-13__42'), undefined)
  assert.equal(findCollectedSourceList('wy', '42'), undefined)
  await collect('42', 'kw', '搜索歌单')
  assert.deepEqual(confirms, ['lists__sync_confirm_tip:浏览歌单'])
  assert.equal(fetches.length, 1)
  assert.equal(userLists.length, 1)
  userLists.push({ id: 'old', source: 'kw', sourceListId: '42', name: '旧收藏' })
  assert.equal(findCollectedSourceList('kw', '42').name, '旧收藏')
  assert.equal(findCollectedSourceList('kw', 'digest-8__42'), created)
  userLists.shift()
  assert.equal(findCollectedSourceList('kw', 'digest-8__42').name, '旧收藏')
  userLists.pop()
  assert.equal(findCollectedSourceList('kw', '42'), undefined)
})

test('请求未完成时连续收藏同一歌单只创建一次，其他平台仍可收藏', async () => {
  let resolveSongs
  const songs = new Promise(resolve => { resolveSongs = resolve })
  loadSongs = async (_, source) => source === 'kw' ? songs : ['other-song']
  const first = collect('42', 'kw', '歌单')
  const second = collect('42', 'kw', '歌单')
  assert.equal(isCollectingSourceList('kw', '42'), true)
  const both = Promise.all([first, second])
  await collect('42', 'wy', '同 ID 的另一张歌单')
  resolveSongs(['song'])
  assert.deepEqual(await both, [findCollectedSourceList('kw', '42'), undefined])
  assert.equal(isCollectingSourceList('kw', '42'), false)
  assert.equal(fetches.filter(([, source]) => source === 'kw').length, 1)
  assert.equal(userLists.length, 2)
  assert.deepEqual(confirms, [])
})

test('加载歌曲期间已有同步收藏时使用现有列表', async () => {
  let resolveSongs
  loadSongs = async () => new Promise(resolve => { resolveSongs = resolve })
  const pending = collect('42', 'kw', '歌单')
  userLists.push({ name: '同步歌单', id: `kw_${toMD5('kw__42')}`, source: 'kw', sourceListId: '42' })
  resolveSongs(['song'])
  assert.equal(await pending, undefined)
  assert.deepEqual(confirms, ['lists__sync_confirm_tip:同步歌单'])
  assert.equal(userLists.length, 1)
})

test('排行榜连续收藏和重复收藏沿用榜单来源 ID', async () => {
  const first = collectBoard('kw__42', '榜单', 'kw')
  assert.equal(isCollectingSourceList('kw', 'board__kw__42'), true)
  const result = await Promise.all([first, collectBoard('kw__42', '榜单', 'kw')])
  const id = `kw_${toMD5('board__kw__42')}`
  assert.deepEqual(userLists, [{ name: '榜单', id, source: 'kw', sourceListId: 'board__kw__42' }])
  assert.deepEqual(result, [userLists[0], undefined])
  assert.equal(findCollectedSourceList('kw', '42'), undefined)
  assert.equal(findCollectedSourceList('kw', 'board__kw__42'), userLists[0])
  userLists[0].name = '改名后的榜单'
  confirmUpdate = true
  assert.equal(await collectBoard('kw__42', '榜单', 'kw'), undefined)
  assert.deepEqual(confirms, ['leaderboard__sync_confirm_tip:改名后的榜单'])
  assert.deepEqual(fetches, [['board', 'kw__42', false], ['board', 'kw__42', true]])
  assert.deepEqual(songsByList.get(id), ['updated-song'])
})

test('收藏或更新请求失败时显示错误并允许重试', async t => {
  t.mock.method(console, 'warn', () => {})
  loadSongs = async () => { throw new Error('offline') }
  assert.equal(await collect('42', 'kw', '歌单'), undefined)
  assert.equal(isCollectingSourceList('kw', '42'), false)
  assert.deepEqual(alerts, ['list__collect_failed'])
  assert.equal(userLists.length, 0)

  loadSongs = async () => ['song']
  await collect('42', 'kw', '歌单')
  const id = userLists[0].id
  confirmUpdate = true
  saveSongs = async () => { throw new Error('write failed') }
  await collect('42', 'kw', '歌单')
  assert.deepEqual(alerts, ['list__collect_failed', 'refresh__failed'])
  assert.deepEqual(songsByList.get(id), ['song'])
  assert.deepEqual(updateTimes, [id])

  saveSongs = async (id, list) => { songsByList.set(id, list) }
  loadSongs = async () => ['updated-song']
  await collect('42', 'kw', '歌单')
  assert.deepEqual(songsByList.get(id), ['updated-song'])
  assert.deepEqual(updateTimes, [id, id])
})

test('歌曲首次写入失败后仍可收藏，重试复用已创建的列表', async t => {
  t.mock.method(console, 'warn', () => {})
  saveSongs = async () => { throw new Error('write failed') }
  assert.equal(await collect('42', 'kw', '写入失败'), undefined)
  assert.deepEqual(alerts, ['list__collect_failed'])
  assert.equal(findCollectedSourceList('kw', '42'), undefined)
  saveSongs = async (id, list) => { songsByList.set(id, list) }
  const created = await collect('42', 'kw', '写入失败')
  assert.equal(userLists.length, 1)
  assert.equal(created, userLists[0])
  assert.equal(findCollectedSourceList('kw', '42'), created)
  assert.deepEqual(songsByList.get(created.id), ['original-song'])
  assert.deepEqual(confirms, [])
})

test('保存期间列表被移除时不报告收藏成功', async () => {
  saveSongs = async () => { userLists.pop() }
  assert.equal(await collect('43', 'kw', '已被移除'), undefined)
  assert.equal(findCollectedSourceList('kw', '43'), undefined)
  assert.equal(isCollectingSourceList('kw', '43'), false)
})

test('重复收藏与手动更新均可选择合并或覆盖，自动更新使用合并', async () => {
  loadSongs = async () => ['a', 'b']
  await collect('42', 'kw', '歌单')
  const list = userLists[0]
  songsByList.set(list.id, ['a', 'local'])
  loadSongs = async () => ['a', 'b', 'c']
  confirmUpdate = true
  await collect('42', 'kw', '歌单')
  assert.deepEqual(songsByList.get(list.id), ['a', 'c', 'local'])
  assert.deepEqual(modes, ['merge', 'merge'])

  loadSongs = async () => ['b', 'new']
  await syncSourceList(list)
  assert.deepEqual(songsByList.get(list.id), ['new', 'local'])
  assert.equal(confirms.length, 1, '自动更新无需弹窗确认')
  assert.equal(modes.at(-1), 'merge')

  confirmUpdate = 'alternate'
  await promptSyncSourceList(list)
  assert.deepEqual(songsByList.get(list.id), ['b', 'new'])
  assert.equal(modes.at(-1), 'overwrite')
  assert.deepEqual(snapshots.get(list.id).localRemovedIds, [])
})

test('来源请求期间删除并重新收藏同一歌单时，旧请求不能覆盖新列表', async () => {
  await collect('42', 'kw', '原歌单')
  const original = userLists[0]
  let release
  loadSongs = async () => new Promise(resolve => { release = resolve })
  const pending = syncSourceList(original)
  userLists.splice(0, 1)
  songsByList.delete(original.id)
  snapshots.delete(original.id)

  loadSongs = async () => ['new-song']
  await collect('42', 'kw', '重新收藏')
  release(['stale-song'])
  await pending
  assert.equal(userLists[0].name, '重新收藏')
  assert.deepEqual(songsByList.get(original.id), ['new-song'])
})

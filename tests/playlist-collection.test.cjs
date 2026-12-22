const assert = require('node:assert/strict')
const test = require('node:test')
const { createHash } = require('node:crypto')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const toMD5 = value => createHash('md5').update(value).digest('hex')
const userLists = []
const songsByList = new Map()
const confirms = []
const alerts = []
const fetches = []
const updateTimes = []
let confirmUpdate
let loadSongs
let saveSongs

const dialog = async message => { alerts.push(message) }
dialog.confirm = async ({ message }) => {
  confirms.push(message)
  return confirmUpdate
}
global.window = { i18n: { t: (key, params) => params ? `${key}:${params.name}` : key } }
stub('@renderer/plugins/Dialog', { dialog })
stub('@renderer/store/list/state', { userLists, tempListMeta: {} })
stub('@renderer/store/list/action', {
  async createUserList({ list, ...info }) {
    if (userLists.some(item => item.id === info.id)) throw new Error('UNIQUE constraint failed: my_list.id')
    userLists.push(info)
    songsByList.set(info.id, list)
  },
  async overwriteListMusics({ listId, musicInfos }) { await saveSongs(listId, musicInfos) },
  setFetchingListStatus() {},
  setUpdateTime() {},
})
stub('@renderer/utils/data', {
  async setListUpdateTime(id) { updateTimes.push(id) },
})
stub('@renderer/store/songList/action', {
  async getListDetailAll(id, source, refresh = false) {
    fetches.push(['songlist', source, id, refresh])
    return loadSongs(id, source, refresh)
  },
})
stub('@renderer/store/leaderboard/action', {
  async getListDetailAll(id, refresh = false) {
    fetches.push(['board', id, refresh])
    return loadSongs(id, undefined, refresh)
  },
})
stub('@renderer/core/player/action', {})
stub('@renderer/utils', { toMD5 })

const collect = require('@renderer/views/songList/Detail/action').addSongListDetail
const collectBoard = require('@renderer/views/Leaderboard/action').addSongListDetail

test.beforeEach(() => {
  userLists.length = confirms.length = alerts.length = fetches.length = updateTimes.length = 0
  songsByList.clear()
  confirmUpdate = false
  loadSongs = async (_, __, refresh) => [refresh ? 'updated-song' : 'original-song']
  saveSongs = async (id, list) => { songsByList.set(id, list) }
})

test('重复收藏已有歌单时确认更新，取消保留原列表和歌曲', async () => {
  await collect('42', 'kw', '收藏歌单')
  const id = `kw_${toMD5('kw__42')}`
  assert.deepEqual(userLists, [{ name: '收藏歌单', id, source: 'kw', sourceListId: '42' }])

  await collect('42', 'kw', '在线名称变化')
  assert.deepEqual(confirms, ['duplicate_list_tip:收藏歌单'])
  assert.deepEqual(songsByList.get(id), ['original-song'])
  assert.equal(fetches.length, 1)

  confirmUpdate = true
  await collect('42', 'kw', '在线名称变化')
  assert.equal(userLists.length, 1)
  assert.equal(userLists[0].name, '收藏歌单')
  assert.deepEqual(fetches.at(-1), ['songlist', 'kw', '42', true])
  assert.deepEqual(songsByList.get(id), ['updated-song'])
  assert.deepEqual(updateTimes, [id])
})

test('按来源和原始歌单 ID 匹配，兼容旧版本的本地 ID', async () => {
  userLists.push(
    { name: '其它平台', id: 'tx__42', source: 'tx', sourceListId: '42' },
    { name: '历史歌单', id: 'kw__42', source: 'kw', sourceListId: '42' },
  )
  confirmUpdate = true
  await collect('42', 'kw', '歌单')
  assert.deepEqual(confirms, ['duplicate_list_tip:历史歌单'])
  assert.deepEqual(songsByList.get('kw__42'), ['updated-song'])
  assert.equal(songsByList.has('tx__42'), false)
  await collect('42', 'wy', '新平台歌单')
  assert.equal(userLists.length, 3)
  assert.equal(userLists.at(-1).source, 'wy')
})

test('请求未完成时连续收藏同一歌单只创建一次，其他平台仍可收藏', async () => {
  let resolveSongs
  const songs = new Promise(resolve => { resolveSongs = resolve })
  loadSongs = async (_, source) => source === 'kw' ? songs : ['other-song']
  const first = collect('42', 'kw', '歌单')
  const second = collect('42', 'kw', '歌单')
  const both = Promise.all([first, second])
  await collect('42', 'wy', '同 ID 的另一张歌单')
  resolveSongs(['song'])
  await both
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
  await pending
  assert.deepEqual(confirms, ['duplicate_list_tip:同步歌单'])
  assert.equal(userLists.length, 1)
})

test('排行榜连续收藏和重复收藏沿用榜单来源 ID', async () => {
  await Promise.all([collectBoard('kw__42', '榜单', 'kw'), collectBoard('kw__42', '榜单', 'kw')])
  const id = `kw_${toMD5('board__kw__42')}`
  assert.deepEqual(userLists, [{ name: '榜单', id, source: 'kw', sourceListId: 'board__kw__42' }])
  confirmUpdate = true
  await collectBoard('kw__42', '榜单', 'kw')
  assert.deepEqual(fetches, [['board', 'kw__42', false], ['board', 'kw__42', true]])
  assert.deepEqual(songsByList.get(id), ['updated-song'])
})

test('收藏或更新请求失败时显示错误并允许重试', async t => {
  t.mock.method(console, 'warn', () => {})
  loadSongs = async () => { throw new Error('offline') }
  await collect('42', 'kw', '歌单')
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
  assert.deepEqual(updateTimes, [])

  saveSongs = async (id, list) => { songsByList.set(id, list) }
  loadSongs = async () => ['updated-song']
  await collect('42', 'kw', '歌单')
  assert.deepEqual(songsByList.get(id), ['updated-song'])
  assert.deepEqual(updateTimes, [id])
})

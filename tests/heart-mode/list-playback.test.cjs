const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')
const { PLAYER_EVENT_NAME: names, DISLIKE_EVENT_NAME: dislikes } = require('@common/ipcNames')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const songs = (...ids) => ids.map(id => ({ id, source: 'wy', meta: {} }))
const settings = { 'list.addMusicLocationType': 'top' }
const handlers = new Map()
const listeners = new Map()
const notifications = []
const changes = []
const plays = []
let holdReply
let full
const db = {
  dislikeInfoAdd: async() => {},
  updateUserLists: async() => {},
  musicOverwrite: async() => {},
  musicsAddWithResult: async() => ({ changed: true }),
  musicsRemoveWithResult: async() => ({ changed: true }),
  musicsPositionUpdateWithResult: async() => ({ changed: true }),
  getListMusics: async() => [],
}

// 保留真实的主进程事件和渲染端缓存，分别控制写入响应和列表通知的到达顺序。
global.lx = { event_list: new (require('@main/event/ListEvent').Event)(), worker: { dbService: db } }
global.lx.event_dislike = new (require('@main/event/DislikeEvent').Event)()
global.window = { lx: { worker: { main: {} } } }
stub('@common/mainIpc', { mainHandle: (name, fn) => handlers.set(name, fn) })
stub('@common/rendererIpc', {
  rendererOn: (name, fn) => listeners.set(name, fn),
  rendererOff: name => listeners.delete(name),
  async rendererInvoke(name, params) {
    const gate = holdReply
    const result = await handlers.get(name)({ params: structuredClone(params) })
    if (gate) await gate.promise
    return result
  },
})
require('@main/modules/commonRenderers/list/rendererEvent').default()
require('@main/modules/commonRenderers/dislike/rendererEvent').default()
const send = (name, data) => {
  const params = structuredClone(data)
  notifications.push({ name, deliver: () => listeners.get(name)({ params }) })
}
require('@main/modules/commonRenderers/list/winRendererEvent').registerRendererEvents(send)
require('@main/modules/commonRenderers/dislike/winRendererEvent').registerRendererEvents(send)
const deliver = name => {
  const notification = notifications.shift()
  assert.equal(notification?.name, name)
  notification.deliver()
}
stub('@common/utils/vueTools', {
  ...require('@common/utils/vueTools'),
  useCssModule: () => ({ editing: 'editing', listsInput: 'name' }),
  onBeforeUnmount() {},
})
const playMusicInfo = {}
stub('@renderer/store/player/state', { attempts: { current: 0 }, playMusicInfo })
const dialog = () => assert.fail('未预期的错误提示')
stub('@renderer/plugins/Dialog', { dialog })
stub('@renderer/plugins/i18n', { useI18n: () => key => key })
stub('@renderer/store/setting', { appSetting: settings })
stub('@renderer/utils/data', {})
stub('@renderer/store/list/collectSourceList', {})
stub('@renderer/utils', {})
stub('@renderer/store/player/action', {})
stub('@renderer/store/songList/action', {
  getListDetail: async() => ({ list: songs('first') }),
  getListDetailAll: async() => full,
})
stub('@renderer/store/leaderboard/action', { getListDetailAll: async() => full })
const list = require('@renderer/store/list/action')
const { allMusicList, tempListMeta, userLists } = require('@renderer/store/list/state')
const player = {
  playList: (id, index) => plays.push(list.getListMusicsFromCache(id)[index]?.id),
  playListById: (id, songId) => player.playList(id, list.getListMusicsFromCache(id).findIndex(song => song.id === songId)),
}
stub('@renderer/core/player/action', player)
stub('@renderer/core/player', player)
const playBoard = require('@renderer/views/Leaderboard/action').playSongListDetail
const playSongs = require('@renderer/views/songList/Detail/action').playSongListDetail
const usePlay = require('@renderer/components/material/OnlineList/usePlay').default
const useToggle = require('@renderer/views/List/MusicList/useMusicToggle').default
const { playTempList } = require('@renderer/core/player/listPlayback')
const dislike = require('@renderer/core/dislikeList')
dislike.registerRemoteDislikeAction()
list.registerAction(ids => changes.push(...ids))

test.beforeEach(() => {
  changes.length = notifications.length = plays.length = 0
  allMusicList.clear()
  userLists.length = 0
  tempListMeta.id = ''
  tempListMeta.downloads = new Map()
  holdReply = null
  full = []
})

test('首次点播榜单，写入先返回时等列表可读再播放', async() => {
  const playing = playBoard('wy__1', songs('a', 'b'), 1)
  await flush()
  assert.deepEqual(plays, [])
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, ['b'])
})

test('切换歌单不能播放旧列表同一行的歌曲，其他列表的通知不能放行', async() => {
  allMusicList.set('temp', songs('old'))
  await global.lx.event_list.list_music_overwrite('other', songs('unrelated'), true)
  const playing = playSongs('1', 'wy', songs('new'))
  await flush()
  deliver(names.list_music_overwrite)
  await flush()
  assert.deepEqual(plays, [])
  // 分页歌单即使没有完整缓存也接收通知，但不能放行其他歌单的写入。
  assert.deepEqual(changes, ['other'])
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, ['new'])
  assert.deepEqual(changes, ['other', 'temp'])
})

test('通知先到时等待写入成功，只应用一次，保留最近播放下载映射', async() => {
  const queue = songs('old')
  allMusicList.set('temp', queue)
  holdReply = Promise.withResolvers()
  const tasks = new Map([['new', { id: 'download_1' }]])
  let done = false
  const update = list.setTempList('recent-plays', songs('new'), tasks).then(() => { done = true })
  await flush()
  deliver(names.list_music_overwrite)
  await flush()
  assert.equal(done, false)
  holdReply.resolve()
  await update
  assert.deepEqual(queue, songs('new'))
  assert.equal(tempListMeta.downloads, tasks)
  assert.deepEqual(changes, ['temp'])
})

test('试听列表顶部添加歌曲后按歌曲 ID 播放，保留已有歌曲并去重', async() => {
  const queue = songs('old')
  allMusicList.set('default', queue)
  const selected = songs('a', 'old', 'b')
  usePlay({ list: selected }, assert.fail).actions.playMany(selected, selected[2])
  await flush()
  assert.deepEqual(plays, [])
  deliver(names.list_music_add)
  await flush()
  assert.deepEqual(queue, songs('a', 'b', 'old'))
  assert.deepEqual(plays, ['b'])
})

test('写入失败保留原队列和下载映射，下一次点播可以继续', async t => {
  allMusicList.set('temp', songs('old'))
  tempListMeta.id = 'recent-plays'
  const downloads = tempListMeta.downloads
  t.mock.method(db, 'musicOverwrite', async() => { throw new Error('write failed') }, { times: 1 })
  await assert.rejects(playBoard('wy__1', songs('other')), /write failed/)
  assert.equal(tempListMeta.id, 'recent-plays')
  assert.equal(tempListMeta.downloads, downloads)
  assert.deepEqual(list.getListMusicsFromCache('temp'), songs('old'))
  const playing = playBoard('wy__1', songs('new'))
  await flush()
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, ['new'])
})

test('同一列表连续点播，先前写入的迟到响应不能触发第二次播放', async() => {
  allMusicList.set('temp', songs('original'))
  holdReply = Promise.withResolvers()
  const first = playBoard('wy__1', songs('a', 'b'), 0)
  await flush()
  deliver(names.list_music_overwrite)
  const old = holdReply
  holdReply = null
  const second = playBoard('wy__1', songs('c', 'd'), 1)
  await flush()
  old.resolve()
  await flush()
  // 先恢复前一个已生效的队列，再允许后一次点播写入。
  deliver(names.list_music_overwrite)
  await flush()
  assert.deepEqual(allMusicList.get('temp'), songs('original'))
  deliver(names.list_music_overwrite)
  await Promise.all([first, second])
  assert.deepEqual(plays, ['d'])
})

test('首次读取的旧数据晚于列表覆盖通知时，保留更新后的缓存和数组引用', async t => {
  const read = Promise.withResolvers()
  t.mock.method(db, 'getListMusics', async() => read.promise)
  const loading = list.getListMusics('temp')
  const updating = list.setTempList('recent-plays', songs('new'))
  await flush()
  deliver(names.list_music_overwrite)
  await updating
  const queue = allMusicList.get('temp')
  read.resolve(songs('old'))
  assert.equal(await loading, queue)
  assert.deepEqual(queue, songs('new'))
})

test('换源只写入一次，等待最后一条缓存通知再播放，跳转不改变已提交的歌单', async() => {
  const queue = songs('old', 'b')
  allMusicList.set('user', queue)
  const replaced = []
  db.musicReplace = async data => {
    replaced.push(data)
    return { position: 0, removeIds: [data.oldId] }
  }
  playMusicInfo.listId = 'user'
  playMusicInfo.musicInfo = queue[0]
  const props = { listId: 'user' }
  const toggle = useToggle(props, { value: queue })
  toggle.handleShowMusicToggleModal(queue[0])
  const replacing = toggle.toggleSource(songs('new')[0])
  props.listId = 'other'
  await flush()
  assert.deepEqual(replaced, [{ listId: 'user', oldId: 'old', musicInfo: songs('new')[0], replaceDuplicate: false }])
  deliver(names.list_music_remove)
  deliver(names.list_music_add)
  await flush()
  assert.deepEqual(plays, [])
  deliver(names.list_music_update_position)
  await replacing
  assert.deepEqual(queue, songs('new', 'b'))
  assert.deepEqual(plays, ['new'])
  assert.deepEqual(changes, ['user', 'user', 'user'])
})

test('换源提交前原曲已删、歌单跳转或等待重复项确认时跳转，取消写入', async() => {
  const { reactive, ref } = require('vue')
  const props = reactive({ listId: 'user' })
  const queue = ref(songs('old', 'duplicate'))
  const toggle = useToggle(props, queue)
  db.musicReplace = assert.fail
  toggle.handleShowMusicToggleModal(queue.value[0])
  props.listId = 'other'
  assert.equal(toggle.isShowMusicToggleModal.value, false)
  await toggle.toggleSource(songs('new')[0])
  toggle.handleShowMusicToggleModal(queue.value[0])
  queue.value = songs('another')
  assert.equal(toggle.isShowMusicToggleModal.value, false)
  await toggle.toggleSource(songs('new')[0])
  queue.value = songs('old', 'duplicate')
  toggle.handleShowMusicToggleModal(queue.value[0])
  const confirm = Promise.withResolvers()
  dialog.confirm = () => confirm.promise
  const replacing = toggle.toggleSource(queue.value[1])
  props.listId = 'new-page'
  props.listId = 'other'
  toggle.handleShowMusicToggleModal(queue.value[0])
  confirm.resolve(true)
  await replacing
  assert.equal(toggle.isShowMusicToggleModal.value, true)
  assert.deepEqual(notifications, [])
})

test('标记不喜欢后立即判断是否切歌，能读到刚添加的规则', async() => {
  const song = { name: 'test', singer: 'artist' }
  const skip = dislike.addDislikeInfo([song]).then(() => dislike.hasDislike(song))
  await flush()
  assert.equal(dislike.hasDislike(song), false)
  deliver(dislikes.add_dislike_music_infos)
  assert.equal(await skip, true)
})

test('红心列表等待缓存期间切换账号，不再播放原账号歌曲', async() => {
  allMusicList.set('temp', songs('original'))
  let ready = true
  const playing = playTempList({ id: 'netease-likes', list: songs('old'), index: 0, canPlay: () => ready })
  await flush()
  ready = false
  deliver(names.list_music_overwrite)
  await flush()
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, [])
  assert.deepEqual(allMusicList.get('temp'), songs('original'))
})

test('同一歌单的旧分页请求不能覆盖后一次点播', async() => {
  const oldPage = Promise.withResolvers()
  full = oldPage.promise
  const first = playSongs('1', 'wy', songs('a'))
  await flush()
  deliver(names.list_music_overwrite)
  await flush()
  full = []
  const second = playSongs('1', 'wy', songs('b'))
  await flush()
  deliver(names.list_music_overwrite)
  await second
  oldPage.resolve(songs('a', 'c'))
  await first
  assert.equal(notifications.length, 0)
  assert.deepEqual(allMusicList.get('temp'), songs('b'))
  assert.deepEqual(plays, ['a', 'b'])
})

test('通知丢失时报错并释放队列，迟到的旧通知不覆盖后续点播', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lost = playBoard('wy__1', songs('a'))
  await flush()
  const late = notifications.shift()
  const rejected = assert.rejects(lost, /Missing cache update/)
  t.mock.timers.tick(10_000)
  await rejected
  const next = playBoard('wy__2', songs('b'))
  await flush()
  deliver(names.list_music_overwrite)
  await next
  late.deliver()
  assert.deepEqual(allMusicList.get('temp'), songs('b'))
  assert.deepEqual(plays, ['b'])
})

test('外部链接指定第二页曲目，完整列表就绪后按从 1 开始的序号播放', async() => {
  full = songs('first', 'second')
  const playLink = require('@renderer/core/useApp/compositions/usePlaySonglist').default()
  const playing = playLink('wy', '123', 2)
  await flush()
  assert.deepEqual(plays, [])
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, ['second'])
  assert.equal(tempListMeta.id, 'wy__123')
})

test('首页起播后补全队列，保持歌曲和播放次数不变', async() => {
  full = songs('a', 'b', 'c')
  const playing = playSongs('1', 'wy', songs('a', 'b'), 1)
  await flush()
  deliver(names.list_music_overwrite)
  await flush()
  assert.deepEqual(plays, ['b'])
  deliver(names.list_music_overwrite)
  await playing
  assert.deepEqual(plays, ['b'])
  assert.deepEqual(allMusicList.get('temp'), full)
})

test('列表重命名的写入先返回时，输入框保留已提交的名称', async() => {
  userLists.push({ id: 'user', name: '原名称' })
  const input = { value: ' 新名称 ' }
  const row = { dataset: { index: '0' }, querySelector: () => input, classList: { remove() {} } }
  const edit = require('@renderer/views/List/MyList/useEditList').default({ dom_lists_list: { value: { querySelector: () => row } } })
  await edit.handleSaveListName()
  assert.equal(input.value, '新名称')
  deliver(names.list_update)
  assert.equal(userLists[0].name, input.value)
})

test('系统播放控件的收藏和取消收藏等写入完成后再查询状态', async t => {
  let onAction
  const updates = []
  const lookup = t.mock.fn(async() => allMusicList.get('love').length > 0)
  db.checkListExistMusic = lookup
  window.app_event = new (require('node:events').EventEmitter)()
  stub('@common/utils', { throttle: fn => fn })
  stub('@renderer/store/player/playProgress', { playProgress: {} })
  stub('@renderer/store/player/lyric', {})
  stub('@renderer/utils/ipc', {
    onPlayerAction: fn => { onAction = fn },
    sendPlayerStatus: update => updates.push(update),
  })
  require('@renderer/core/useApp/usePlayer/usePlayStatus').default()
  playMusicInfo.musicInfo = songs('current')[0]
  allMusicList.set('love', [])
  for (const [action, name] of [['collect', names.list_music_add], ['unCollect', names.list_music_remove]]) {
    const pending = onAction({ params: { action } })
    await flush()
    assert.equal(lookup.mock.callCount(), updates.length)
    deliver(name)
    await pending
  }
  assert.deepEqual(updates, [{ collect: true }, { collect: false }])
})

test('12 个受保护歌单占满时，试听列表仍能在提交后按 ID 点播', async t => {
  const { registerProtectedListIdsProvider, resetListCacheState } = require('@renderer/store/list/listManage/cache')
  t.after(resetListCacheState)
  const protectedIds = Array.from({ length: 12 }, (_, i) => 'p' + i)
  for (const id of protectedIds) allMusicList.set(id, songs(id))
  registerProtectedListIdsProvider(() => protectedIds)
  const committed = new Map()
  t.mock.method(db, 'musicsAddWithResult', async(id, tracks) => {
    committed.set(id, tracks)
    return { changed: true }
  })
  t.mock.method(player, 'playListById', (id, songId) => {
    plays.push(committed.get(id)?.find(song => song.id === songId)?.id)
  })
  usePlay({ list: songs('new') }, assert.fail).actions.play(0)
  await flush()
  assert.deepEqual(plays, [])
  deliver(names.list_music_add)
  await flush()
  assert.deepEqual(plays, ['new'])
  // 点播不应挤掉仍在使用的其他歌单。
  assert.equal(allMusicList.has('default'), false)
  assert.equal(allMusicList.size, 12)
})

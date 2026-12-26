const test = require('node:test')
const assert = require('node:assert/strict')
const { PLAYER_EVENT_NAME } = require('@common/ipcNames')
const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }

test('短暂隐藏不清缓存，持续隐藏分时回收，显示和卸载取消后续检查', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = []
  let unmount
  global.document = Object.assign(new EventTarget(), { hidden: false })
  global.window = { lx: { worker: { main: 'main', download: 'download' } } }
  t.after(() => { delete global.window; delete global.document })
  stub('@common/utils/vueTools', { onBeforeUnmount(fn) { unmount = fn } })
  stub('@common/rendererIpc', { async rendererInvoke(name, params) { events.push([name, params]) } })
  stub('@renderer/store/player/state', { playInfo: { playerListId: 'playing' } })
  let search = 'view'
  stub('@renderer/store/list/listManage/cache', { trimListCache: () => 'view', getActiveSearchId: () => search })
  stub('@renderer/worker/utils', { async releaseIdleWorker(name) { events.push(name) } })
  require('@renderer/core/useApp/useBackground').default()
  const hide = hidden => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  hide(true)
  t.mock.timers.tick(29000)
  hide(false)
  t.mock.timers.tick(120000)
  assert.deepEqual(events, [])
  hide(true)
  t.mock.timers.tick(30000)
  const trim = [PLAYER_EVENT_NAME.list_trim, { playing: 'playing', display: 'view', search: 'view' }]
  assert.deepEqual(events, [trim])
  search = null
  t.mock.timers.tick(90000)
  const closed = [PLAYER_EVENT_NAME.list_trim, { playing: 'playing', display: 'view', search: null }]
  assert.deepEqual(events, [trim, closed, 'main', 'download'])
  unmount()
  t.mock.timers.tick(120000)
  assert.equal(events.length, 4)
})

const test = require('node:test')
const assert = require('node:assert/strict')
const { createAudio, setMediaDeviceId, setResource, setStop } = require('@renderer/plugins/player')
const flush = () => new Promise(resolve => setImmediate(resolve))

let current
class Audio extends EventTarget {
  constructor() {
    super()
    current = this
    this.sinkId = 'default'
    this.src = ''
  }

  async setSinkId(id) {
    await this.pending?.promise
    this.sinkId = id
  }

  pause() {}
  load() {}
  removeAttribute() { this.src = '' }
}
global.window = { Audio }
createAudio()

test('切歌时新元素继承正在切换的设备，旧元素迟到不覆盖新选择', async() => {
  await setMediaDeviceId('speaker')
  const old = current
  old.pending = Promise.withResolvers()
  const switching = setMediaDeviceId('headset')
  setResource('song-2', 2)
  await flush()
  assert.equal(current.src, 'song-2')
  assert.equal(current.sinkId, 'headset')

  await setMediaDeviceId('bluetooth')
  old.pending.resolve()
  await switching
  setResource('song-3', 3)
  await flush()
  assert.equal(current.sinkId, 'bluetooth')
})
test('切换设备失败保留已生效的设备，切回默认设备后切歌保持默认', async() => {
  await setMediaDeviceId('headset')
  current.pending = Promise.withResolvers()
  const switching = setMediaDeviceId('missing')
  current.pending.reject(new Error('unavailable'))
  await assert.rejects(switching, /unavailable/)
  setResource('song-4', 4)
  await flush()
  assert.equal(current.sinkId, 'headset')
  await setMediaDeviceId('default')
  setResource('song-5', 5)
  assert.equal(current.sinkId, 'default')
  setStop()
})
test('同一元素上的旧设备请求最后完成，实际输出仍以新选择为准', async() => {
  const pending = current.pending = Promise.withResolvers()
  const old = setMediaDeviceId('speaker')
  current.pending = null
  await setMediaDeviceId('headset')
  pending.resolve()
  await old
  assert.equal(current.sinkId, 'headset')
})

test('旧设备请求迟到，无论成功或失败都不改写新选择或触发默认设备回退', async t => {
  const { effectScope, reactive } = require('vue')
  const scope = effectScope()
  const saved = []
  const appSetting = reactive({ 'player.mediaDeviceId': 'speaker' })
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  stub('@common/utils/vueTools', { ...require('@common/utils/vueTools'), onBeforeUnmount() {} })
  stub('@renderer/core/player/action', {})
  stub('@renderer/plugins/Dialog', {})
  stub('@renderer/store/player/state', {})
  stub('@renderer/store/setting', {
    appSetting,
    saveMediaDeviceId(id) {
      saved.push(id)
      appSetting['player.mediaDeviceId'] = id
    },
  })
  navigator.mediaDevices = {
    enumerateDevices: async() => ['speaker', 'headset', 'bluetooth', 'default'].map(deviceId => ({ kind: 'audiooutput', deviceId, label: deviceId })),
    addEventListener() {},
  }
  t.after(() => { scope.stop(); delete navigator.mediaDevices })
  scope.run(require('@renderer/core/useApp/usePlayer/useMediaDevice').default)

  for (const [attempt, next, fail] of [[6, 'bluetooth', false], [7, 'speaker', true], [8, 'speaker', false]]) {
    await flush()
    saved.length = 0
    const pending = current.pending = Promise.withResolvers()
    appSetting['player.mediaDeviceId'] = 'headset'
    await flush()
    setResource('song-' + attempt, attempt)
    await flush()
    assert.equal(current.sinkId, 'headset')
    appSetting['player.mediaDeviceId'] = next
    await flush()
    if (fail) pending.reject(new Error('removed'))
    else pending.resolve()
    await flush()
    assert.deepEqual(saved, [next])
    assert.equal(current.sinkId, next)
    assert.equal(appSetting['player.mediaDeviceId'], next)
  }

  saved.length = 0
  const old = current.pending = Promise.withResolvers()
  appSetting['player.mediaDeviceId'] = 'headset'
  await flush()
  setResource('song-9', 9)
  await flush()
  old.reject(new Error('old element removed'))
  await flush()
  assert.deepEqual(saved, ['headset'])
  assert.equal(current.sinkId, 'headset')

  saved.length = 0
  const requests = []
  const setSinkId = Audio.prototype.setSinkId
  t.mock.method(Audio.prototype, 'setSinkId', async function(id) {
    requests.push(id)
    if (requests.length === 1) throw new Error('temporary failure')
    await setSinkId.call(this, id)
  })
  for (const attempt of [10, 11]) {
    await setResource('song-' + attempt, attempt)
    assert.equal(current.sinkId, appSetting['player.mediaDeviceId'])
    assert.equal(current.src, 'song-' + attempt)
  }
  assert.deepEqual(requests, ['headset', 'headset', 'headset'])
  assert.deepEqual(saved, [])
})

test('已下载歌曲在开发和生产页面都从本地播放，刷新或文件丢失时仍可换源', async() => {
  const { resolve } = require('node:path')
  const { fileURLToPath } = require('node:url')
  const file = resolve('试听 #1 100%.wav')
  const musicInfo = { metadata: { filePath: file, musicInfo: { id: 'wy_74' } } }
  const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
  stub('@renderer/utils/music', { getDownloadFilePath: async item => item.metadata.filePath })
  stub('@renderer/store/download/utils', { buildSavePath: () => '' })
  stub('@renderer/core/music/utils', {})
  stub('@renderer/core/music/online', { getMusicUrl: async opts => opts.musicInfo.id })
  const { getMusicUrl } = require('@renderer/core/music/download')
  const url = await getMusicUrl({ musicInfo, isRefresh: false })
  for (const page of ['http://localhost:9080/', 'file:///dist/index.html']) {
    const src = new URL(url, page)
    assert.equal(src.protocol, 'file:')
    assert.equal(fileURLToPath(src), file)
  }
  assert.equal(await getMusicUrl({ musicInfo, isRefresh: true }), 'wy_74')
  musicInfo.metadata.filePath = ''
  assert.equal(await getMusicUrl({ musicInfo, isRefresh: false }), 'wy_74')
})

test('切歌时继承的设备失效，等待同一元素上用户新选的设备就绪再加载', async t => {
  await setMediaDeviceId('headset')
  const old = Promise.withResolvers()
  const latest = Promise.withResolvers()
  t.mock.method(Audio.prototype, 'setSinkId', async function(id) {
    await (id === 'headset' ? old : latest).promise
    this.sinkId = id
  })
  const loading = setResource('song-12', 12)
  const switching = setMediaDeviceId('speaker')
  old.reject(new Error('removed'))
  await flush()
  assert.equal(current.src, '')
  latest.resolve()
  await switching
  await loading
  assert.equal(current.sinkId, 'speaker')
  assert.equal(current.src, 'song-12')
})

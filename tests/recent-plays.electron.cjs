const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

module.exports = async({ wc, js, wait, keyboard, playDownload, hover, capture, pass }) => {
  const win = require('electron').BrowserWindow.fromWebContents(wc)
  await js(`
    window.recentTab = () => document.querySelector('#my-list button[aria-label="最近播放"]')
    window.recentView = () => document.querySelector('#my-list section')
    window.recentRows = () => [...document.querySelectorAll('#my-list .list-item')]
    window.recentNames = () => recentRows().map(row => row.querySelector('.name > .name').textContent)
    window.readRecent = () => require('electron').ipcRenderer.invoke('winMain_get_recent_plays')
    window.recentFilter = text => {
      const input = recentView().querySelector('input')
      input.focus()
      input.value = text
      input.dispatchEvent(new Event('input', {bubbles:true}))
    }
    window.rowButton = i => recentRows()[i].querySelector('.num button')
    window.modalBtn = i => document.querySelectorAll('[data-lx-modal] footer button')[i]
    recentTab().focus()
  `)
  if (pass === 'recent-start') {
    await js(`{
      const ipc = require('electron').ipcRenderer
      const invoke = ipc.invoke
      ipc.invoke = function (name, ...args) {
        if (name !== 'winMain_get_recent_plays') return invoke.call(ipc, name, ...args)
        ipc.invoke = invoke
        return Promise.reject(new Error('simulated read failure'))
      }
      true
    }`)
  }
  keyboard('Enter')
  await wait('recentTab().ariaCurrent === "page" && recentView()')
  const original = ['wy_1', 'wy_2', 'wy_3']
  if (pass === 'recent-resume') {
    await wait('songId() === "download_74" && recentRows().length === 1 && recentNames()[0] === "慢车"')
    assert.equal(await js('out.length'), 0)
    await js('location.hash = "#/list?id=default"')
    await wait('!recentView() && recentRows().length === 3')
    await js('clickKey("player__play")')
    await wait(async() => await js('readRecent().then(rows => rows[0]?.downloadId)') === 'download_74')
    await js('rightClick(document.querySelector("[data-detail-trigger]"))')
    await wait('recentTab().ariaCurrent === "page" && recentNames()[0] === "Download test" && recentRows()[0].ariaCurrent === "true"')
    assert.deepEqual(await js('readRecent().then(rows => rows.map(row => row.musicInfo.id))'), ['wy_74', 'wy_2'])
    console.log('PASS recent plays paused restart, download restore and cover navigation')
    return
  }
  if (pass === 'recent-start') {
    await wait('recentView().innerText.includes("无法读取播放记录") && findText("重试")')
    await js('findText("重试").click()')
    await wait('recentView().innerText.includes("300")')
    await capture(wc, 'recent-empty')
    await js(`
      location.hash = '#/list?id=default'
      require('electron').ipcRenderer.invoke('player_list_music_add', {
        id: 'default', addMusicLocationType: 'bottom',
        musicInfos: ['晴窗', '慢车', '远山 · Long Title '.repeat(16)].map((name, index) => ({
          id: 'wy_' + (index + 1), source: 'wy', name, singer: index === 1 ? 'Guest' : 'LX Test', interval: '00:45',
          meta: { songId: index + 1, picUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=', albumName: 'Album', qualitys: [], _qualitys: {} }
        }))
      })
    `)
    await wait('recentRows().length === 3 && !recentView()')
    for (const index of [0, 1, 2, 0]) {
      await js('rowButton(' + index + ').click()')
      await wait('songId() === "wy_' + (index + 1) + '" && navigator.mediaSession.playbackState === "playing"')
      await wait(async() => await js('readRecent().then(rows => rows[0]?.musicInfo.id)') === original[index])
    }
    await playDownload(false)
    await wait(async() => await js('readRecent().then(rows => rows[0]?.downloadId)') === 'download_74')
    assert.deepEqual(await js('readRecent().then(rows => rows.map(row => row.musicInfo.id))'), ['wy_74', 'wy_1', 'wy_3', 'wy_2'])
    return
  }
  await wait('recentRows().length === 4')
  assert.equal(await js('out.length'), 0)
  assert.deepEqual(await js('recentNames().map(name => name.slice(0,2))'), ['Do', '晴窗', '远山', '慢车'])
  await hover('recentRows()[1].querySelector(".name")')
  await delay(1000)
  assert.equal(await js('visibleTip()'), '')
  await capture(wc, 'recent-list')
  for (const type of ['keyDown', 'keyUp']) {
    wc.sendInputEvent({ type, keyCode: 'F', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
  }
  await wait('document.activeElement === recentView().querySelector("input")')
  await js('recentFilter("找不到")')
  await wait('recentView().innerText.includes("没有匹配") && findText("播放全部").disabled')
  await js('recentFilter("guest")')
  await wait('recentNames().length === 1 && recentNames()[0] === "慢车"')
  keyboard('Escape')
  await wait('recentRows().length === 4')
  await js('rowButton(1).focus()')
  keyboard('Enter')
  await wait('songId() === "wy_1" && recentNames()[0] === "晴窗" && recentRows()[0].ariaCurrent === "true"')
  await js('clickKey("player__next")')
  await wait('songId() === "wy_3" && recentNames()[0].startsWith("远山")')
  await js('rowButton(2).click()')
  await wait('songId() === "download_74" && recentNames()[0] === "Download test"')
  win.setResizable(true)
  win.setContentSize(740, 510)
  const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
  await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); i18n.setLanguage("en-us")')
  await wait('findText("Clear history")')
  await delay(400)
  await capture(wc, 'recent-small-dark')
  assert.ok(await js(`[...document.querySelectorAll('#my-list button[aria-current=page], #my-list section header button, #my-list .list-item')]
    .every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth)`))
  await js('i18n.setLanguage("zh-cn")')
  await wait('findText("清空记录")')
  await js('recentRows()[0].querySelector("[data-song-more]").focus()')
  keyboard('Enter')
  await wait('findText("从最近播放移除")')
  await js('findText("从最近播放移除").click()')
  await wait('recentRows().length === 3 && !recentNames().includes("Download test")')
  assert.equal(await js('songId()'), 'download_74')
  await js('findText("清空记录").click()')
  await wait('modalBtn(0)')
  await js('modalBtn(0).click()')
  await wait('!modalBtn(0)')
  assert.equal(await js('recentRows().length'), 3)
  await js(`
    for (const row of recentRows().slice(0, 2)) {
      row.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }))
    }
    rightClick(recentRows()[0])
  `)
  await wait('findText("从最近播放移除（2 首）")')
  await js('findText("从最近播放移除（2 首）").click()')
  await wait('modalBtn(1)')
  await js('modalBtn(1).click()')
  await wait('!modalBtn(1) && recentRows().length === 1 && recentNames()[0] === "慢车"')
  await js('findText("清空记录").click()')
  await wait('modalBtn(1)')
  await js('modalBtn(1).click()')
  await wait('!modalBtn(1) && recentView().innerText.includes("300")')
  assert.deepEqual(await js('readRecent()'), [])
  assert.deepEqual(await js('defaultSongs()'), original)
  assert.equal(await js('songId()'), 'download_74')
  await js('clickKey("player__next")')
  await wait('recentRows().length === 1 && recentNames()[0] === "慢车"')
  await js('clickKey("player__prev")')
  await wait('songId() === "download_74" && recentNames()[0] === "Download test"')
  await js('rightClick(recentRows()[0])')
  await wait('findText("从最近播放移除")')
  await js('findText("从最近播放移除").click()')
  await wait('recentRows().length === 1 && recentNames()[0] === "慢车"')
  await wait(async() => {
    const info = await js('require("electron").ipcRenderer.invoke("winMain_get_data","playInfo")')
    return info?.listId === 'temp' && info.index === 2 && info.recentDownloads?.[0]?.[1] === 'download_74'
  })
  console.log('PASS recent plays persistence, reorder, search, download, delete and independent queue')
}

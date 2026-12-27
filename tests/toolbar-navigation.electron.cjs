// 先构建主进程和渲染进程，再运行 node tests/toolbar-navigation.electron.cjs。
// 覆盖跨页面导航、状态恢复与在线刷新（隔离用户目录与模拟网络）。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-toolbar-'))
  try {
    for (const pass of ['navigation', 'source-sync-restart']) {
      const run = require('node:child_process').spawnSync(require('electron'), [
        '--user-data-dir=' + dir, '--mute-audio', __filename, pass,
      ], { timeout: 120000, env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_TOOLBAR_DIR: dir }, stdio: 'inherit' })
      assert.equal(run.status, 0, String(run.error?.message ?? run.status))
    }
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
} else {
  const dir = process.env.LX_TOOLBAR_DIR
  assert.ok(dir && path.basename(dir).startsWith('lx-toolbar-') && dir === process.env.HOME)
  const { app, ipcMain, globalShortcut, safeStorage, BrowserWindow } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  app.on('browser-window-created', (_, win) => { win.show = () => {} })
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)

  function fixtures() {
    const { Writable, Readable } = require('node:stream')
    window.requests = []
    window.__state = {
      rankVersion: 1,
      searchVersion: 1,
      songListVersion: 1,
      detailVersion: 1,
      failRank: false,
      failSearch: false,
      failSongList: false,
      failDetail: false,
      holdSearch: 0,
    }
    window.__pendingSearch = []
    require('node:http').request = require('node:https').request = (opts, callback) => {
      const req = new Writable({ autoDestroy: false, write: (_, __, done) => done() })
      req.abort = () => req.destroy()
      req.on('finish', () => {
        const url = new URL(opts.path, 'https://' + (opts.hostname || opts.host))
        window.requests.push(url.href)
        const state = window.__state
        let data
        let fail = false
        let isMusicSearch = false
        if (url.hostname === 'search.kuwo.cn') {
          const text = url.searchParams.get('all') || ''
          if (url.searchParams.get('ft') === 'playlist') {
            if (state.failSearch) fail = true
            else {
              data = JSON.stringify({
                TOTAL: text === '词B' ? '1' : '60',
                abslist: Array.from({ length: text === '词B' ? 1 : 15 }, (_, i) => ({
                  playlistid: text === '已收歌单' && !i ? state.savedPlaylistId : 10000 + state.searchVersion * 100 + i,
                  name: `测试歌单 v${state.searchVersion} ${text} ${i}`,
                  nickname: text,
                  intro: '测试',
                  songnum: 2,
                  playcnt: 3,
                  pic: i === 0 ? '?n=1' : i === 1 ? 'https://cover.invalid/main.jpg' : '',
                  hts_pic: i === 1 ? 'https://cover.invalid/backup.jpg' : '?n=1',
                })),
              })
            }
          } else {
            isMusicSearch = true
            if (state.failSearch) fail = true
            else {
              data = {
                TOTAL: '60',
                abslist: [{
                  MUSICRID: 'MUSIC_' + (state.searchVersion * 100 + 1),
                  SONGNAME: `${text}的歌 v${state.searchVersion}`,
                  ARTIST: text,
                  DURATION: '218',
                  N_MINFO: 'level:standard,bitrate:128,format:mp3,size:3M',
                }],
              }
            }
          }
        } else if (url.hostname === 'wapi.kuwo.cn') {
          if (state.failSongList) fail = true
          else {
            const page = Number(url.searchParams.get('pn') || 1)
            data = {
              code: 200,
              data: {
                total: 60,
                pn: page,
                rn: 30,
                data: Array.from({ length: 30 }, (_, i) => ({
                  id: 500 + state.songListVersion * 100 + i,
                  digest: 8,
                  uname: '作者',
                  name: `测试歌单 v${state.songListVersion} p${page} ${i}`,
                  total: 2,
                  img: '',
                  listencnt: 1000,
                  favorcnt: 50,
                  desc: '简介',
                })),
              },
            }
          }
        } else if (url.hostname === 'nplserver.kuwo.cn') {
          if (state.failDetail) fail = true
          else {
            const detailSong = i => ({
              N_MINFO: 'level:standard,bitrate:128,format:mp3,size:3M',
              artist: '歌手',
              name: `详情歌曲 v${state.detailVersion} ${i}`,
              album: '专辑',
              albumid: 1,
              id: 7000 + state.detailVersion * 10 + i,
              duration: 200,
            })
            data = {
              result: 'ok',
              title: `测试详情 v${state.detailVersion}`,
              pic: '?n=1',
              info: state.detailVersion === 1 ? '歌单简介。'.repeat(200) : '简介',
              uname: '作者',
              musiclist: [detailSong(1), detailSong(2)],
              rn: 30,
              total: 2,
              playnum: 0,
            }
          }
        } else if (url.pathname.includes('/rank/song')) {
          if (state.failRank) fail = true
          else {
            const page = Number(url.searchParams.get('page') || 1)
            data = {
              errcode: 0,
              data: {
                total: 200,
                page,
                info: Array.from({ length: 100 }, (_, i) => ({
                  songname: `榜单 v${state.rankVersion} p${page} ${i + 1}`,
                  audio_id: (page - 1) * 100 + i + 1,
                  hash: 'song' + ((page - 1) * 100 + i),
                  authors: [{ author_name: '歌手' }],
                  remark: '专辑',
                  duration: 200,
                  filesize: 1024,
                  '320filesize': 0,
                  sqfilesize: 0,
                  filesize_high: 0,
                })),
              },
            }
          }
        } else if (url.hostname === 'interface.music.163.com' && url.pathname === '/eapi/batch') {
          const track = {
            id: 31,
            name: '详情歌曲 v1 1',
            dt: 200000,
            ar: [{ name: '歌手' }],
            al: { name: '专辑' },
            privilege: { id: 31, maxbr: 128000 },
          }
          data = state.failMatch ? { code: 500 } : { code: 200, result: { songs: [track] } }
        } else if (url.hostname === 'tips.kuwo.cn') {
          const w = url.searchParams.get('w') || ''
          data = { WORDITEMS: [{ RELWORD: w + ' 候选' }, { RELWORD: w + ' 歌曲' }] }
        } else if (url.hostname === 'hotword.kuwo.cn') {
          data = { status: 'ok', tagvalue: [{ key: '热门歌曲' }] }
        }
        if (fail || data == null) {
          req.destroy(new Error('offline'))
          return
        }
        const reply = () => {
          const res = Readable.from([Buffer.from(JSON.stringify(data))])
          callback(Object.assign(res, { statusCode: 200, headers: { 'content-type': 'application/json' } }))
        }
        if (isMusicSearch && state.holdSearch > 0) {
          state.holdSearch--
          window.__pendingSearch.push(reply)
          return
        }
        if (url.hostname === 'nplserver.kuwo.cn' && state.holdDetail) {
          state.holdDetail = false
          window.__replyDetail = reply
          return
        }
        if (url.pathname.includes('/rank/song') && state.holdRank) {
          state.holdRank = false
          window.__replyRank = reply
          return
        }
        reply()
      })
      return req
    }
  }

  const handle = ipcMain.handle.bind(ipcMain)
  const likeWrites = []
  let addAttempts = 0
  let failAdd = false
  let failLookup = false
  ipcMain.handle = (name, fn) => handle(name, async(event, data) => {
    if (failLookup && name === 'player_list_music_get_list_ids') throw new Error('mock lookup failed')
    if (name === 'player_list_music_add') {
      addAttempts++
      if (failAdd) throw new Error('mock write failed')
    }
    if (name === 'winMain_netease') {
      const account = { ready: true, nickname: '测试账号', revision: 1, persistent: false }
      if (data.op === 'setLike') likeWrites.push(data.id)
      return data.op === 'likes' ? { account, likedIds: ['31'] } : { account }
    }
    if (name === 'winMain_get_data') {
      if (data === 'viewPrevState') return null
      if (data === 'leaderboardSetting') return { source: 'kg', boardId: 'kg__8888' }
      if (data === 'songListSetting') return { source: 'kw', tagId: '', sortId: 'new' }
      if (data === 'searchSetting') return { temp_source: 'kw', source: 'all', type: 'music' }
      if (data === 'searchHistoryList') return []
    }
    const result = await fn(event, data)
    if (name === 'common_get_app_setting') {
      await event.sender.executeJavaScript('(' + fixtures.toString() + ')()')
      Object.assign(result, {
        'common.isAgreePact': true,
        'common.langId': 'zh-cn',
        'download.enable': false,
        'search.isShowHistorySearch': false,
        'search.isShowHotSearch': false,
      })
    }
    return result
  })
  const saved = []
  ipcMain.on('winMain_save_data', (_, { path: dataPath, data }) => {
    if (dataPath === 'viewPrevState') saved.push(data)
  })
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (name, fn) => name === 'winMain_update_check' ? ipcMain : on(name, fn)
  const coverRequests = []
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
      if (request.url.startsWith('https://cover.invalid/')) coverRequests.push(request.url)
      done({ cancel: true })
    })
    wc.on('did-finish-load', () => {
      if (!wc.getURL().includes('/index.html')) return
      wc.setBackgroundThrottling(false)
      const uncaught = []
      wc.on('console-message', ({ message }) => {
        if (message.includes('Uncaught')) uncaught.push(message)
      })
      run(wc).then(() => {
        assert.deepEqual(uncaught, [])
        assert.ok(saved.every(state => state.url !== '/songList/detail' && state.url !== '/'))
        console.log('PASS toolbar navigation and refresh')
        app.exit(0)
      }).catch(async error => {
        await cap(wc, 'toolbar-failure')
        console.error(error, uncaught, await wc.executeJavaScript('[location.hash, document.body.innerText.slice(0, 400), window.__state, window.requests.slice(-20)]'))
        app.exit(1)
      })
    })
  })
  async function cap(wc, name) {
    if (!process.env.LX_TOOLBAR_SHOTS) return
    await delay(250)
    const dir = process.env.LX_TOOLBAR_SHOTS
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name + '.png'), (await wc.capturePage()).resize({ width: 1080 }).toPNG())
  }
  async function run(wc) {
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const js = code => wc.executeJavaScript(code, true)
    const wait = async(code, tries = 200) => {
      for (let i = 0; i < tries; i++) {
        if (await js('!!(' + code + ')')) return
        await delay(50)
      }
      throw new Error('Timeout: ' + code)
    }
    const hover = async expr => {
      await wait(`(() => {
        const target = ${expr}
        if (!target) return false
        // 右键菜单展开时已经能命中，但缩放和位移会让发送鼠标事件时的坐标落在其他行。
        const menu = target.closest('[role="toolbar"][aria-hidden="false"]')
        if (menu && (getComputedStyle(menu).opacity !== '1' || menu.getAnimations().some(animation => animation.playState === 'running'))) return false
        const rect = target.getBoundingClientRect()
        const x = Math.round(rect.x + rect.width / 2)
        const y = Math.round(rect.y + rect.height / 2)
        window.point = { x, y }
        const hit = document.elementFromPoint(x, y)
        return !!hit && (target === hit || target.contains(hit))
      })()`)
      const point = await js('window.point')
      wc.sendInputEvent({ type: 'mouseMove', ...point })
      return point
    }
    const click = async expr => {
      const point = await hover(expr)
      wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
    }
    const assertNoTip = async expr => {
      await hover(expr)
      await delay(650)
      assert.equal(await js('visibleTip()'), '', expr)
      assert.equal(await js('!!(' + expr + ').closest("[title]")'), false, expr)
    }
    const key = keyCode => {
      wc.sendInputEvent({ type: 'keyDown', keyCode })
      if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode })
    }

    await wait('document.querySelector("#toolbar input") && location.hash.length > 3')
    const collectButton = 'findButton("收藏")'
    const collectionTrigger = 'document.querySelector("#view button[aria-label=管理收藏]")'
    const collectNotice = '[...document.querySelectorAll("#container [role=status]")].some(el => el.innerText.trim() === "歌单已收藏")'
    const collected = 'findButton("已收藏")'
    const collectedLists = 'lxData.userLists.filter(list => list.source === "kw" && list.sourceListId === query().get("id"))'
    const updateDialog = 'document.querySelector(\'[role="dialog"][aria-modal="true"]\')'
    const updatePrompt = `${updateDialog}?.querySelector("h2")?.innerText === "更新歌单「测试详情 v3」"`
    const hasFirstMergeTip = `${updateDialog}.innerText.includes("首次合并旧版收藏的歌单")`
    const dialogButton = name => `[...${updateDialog}.querySelectorAll('button')].find(button => button.innerText.trim() === ${JSON.stringify(name)})`
    const updateItem = 'findButton("更新…")'
    const removeItem = 'findButton("取消收藏…")'
    const openUpdate = async() => {
      await click(collectionTrigger)
      await wait(`document.activeElement === ${updateItem} && !!${removeItem}`)
      await click(updateItem)
    }
    await js(`window.findButton = t => [...document.querySelectorAll('#view button')].find(b => b.innerText.trim() === t); true`)
    if (process.argv.at(-1) === 'source-sync-restart') {
      await wait('lxData.userLists?.some(list => list.name === "测试详情 v3")')
      const savedLists = await global.lx.worker.dbService.getAllUserList()
      const playlist = savedLists.find(list => list.name === '测试详情 v3')
      const expected = ['本地追加歌曲', '详情歌曲 v1 1', '详情歌曲 v1 2']
      let names = []
      for (let i = 0; i < 200; i++) {
        names = (await global.lx.worker.dbService.getListMusics(playlist.id)).map(song => song.name)
        if (JSON.stringify(names) === JSON.stringify(expected)) break
        await delay(50)
      }
      assert.deepEqual(names, expected, '启动自动合并应保留本地歌曲')
      assert.deepEqual((await global.lx.worker.dbService.getSourceListSyncState(playlist.id)).localAddedIds, ['kw_manual'])
      assert.equal(await js('!!document.querySelector(\'[role="dialog"][aria-modal="true"]\')'), false)
      console.log('PASS automatic source list merge after restart')

      // 使用之前开启了自动更新的来源歌单，核对保留、再次收藏和移除的真实持久化结果。
      const db = global.lx.worker.dbService
      const events = global.lx.event_list
      const before = await db.getListMusics(playlist.id)
      await events.list_music_remove(playlist.id, [before[1].id])
      await events.list_music_update_position(playlist.id, 0, [before[2].id])
      await events.list_update([{ ...playlist, name: '我的手动歌单' }])
      const kept = await db.getListMusics(playlist.id)
      assert.deepEqual(kept.map(song => song.name), ['详情歌曲 v1 2', '本地追加歌曲'])
      await js(`location.hash = '/songList/detail?source=kw&id=${playlist.sourceListId}&page=1'`)
      await wait(`${collected} && !findButton("播放全部")?.disabled && document.body.innerText.includes('详情歌曲 v1 1')`)
      if (process.env.LX_TOOLBAR_SHOTS) {
        const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
        BrowserWindow.fromWebContents(wc).setContentSize(828, 540)
        await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); true')
        await delay(500)
      }
      await click(collectionTrigger)
      await wait(`document.activeElement === ${updateItem}`)
      await cap(wc, 'playlist-menu-narrow-dark')
      await click(removeItem)
      await wait(`${updateDialog}?.ariaLabel === '取消收藏歌单「我的手动歌单」？' && document.activeElement === ${dialogButton('保留本地歌单')}`)
      await cap(wc, 'playlist-keep-narrow-dark')
      await click(dialogButton('保留本地歌单'))
      await wait(`!${updateDialog} && document.activeElement === ${collectButton} && !${collectionTrigger} && document.body.innerText.includes('已取消收藏，歌单已保留')`)
      const local = (await db.getAllUserList()).find(list => list.id === playlist.id)
      assert.ok(local && local.name === '我的手动歌单' && !local.source && !local.sourceListId)
      assert.deepEqual(await db.getListMusics(local.id), kept)
      assert.equal(await db.getSourceListSyncState(local.id), undefined)
      await delay(1100)
      const updateInfo = await js("require('electron').ipcRenderer.invoke('winMain_get_data', 'listUpdateInfo')")
      assert.equal(updateInfo[local.id], undefined)

      await click(collectButton)
      await wait(`${collected} && document.body.innerText.includes('歌单已收藏')`)
      const fresh = (await db.getAllUserList()).find(item => item.sourceListId === playlist.sourceListId)
      assert.ok(fresh && fresh.id !== local.id)
      assert.deepEqual((await db.getListMusics(fresh.id)).map(song => song.name), ['详情歌曲 v1 1', '详情歌曲 v1 2'])
      const detailHash = await js('location.hash')
      await js("location.hash = '/list'")
      await click('document.querySelector(\'#my-list .user-list[aria-label="测试详情 v1"] span\')')
      await wait(`location.hash.includes("${fresh.id}") && document.body.innerText.includes("详情歌曲 v1 1")`)
      await js(`location.hash = ${JSON.stringify(detailHash)}`)
      await wait(`${collected} && !findButton("播放全部")?.disabled`)
      await click(collected)
      await wait(`${updateDialog} && document.activeElement === ${dialogButton('保留本地歌单')}`)
      key('Escape')
      await wait(`!${updateDialog} && document.activeElement === ${collected}`)
      await click(collected)
      await wait(`${updateDialog} && document.activeElement === ${dialogButton('保留本地歌单')}`)
      await events.list_music_add(fresh.id, [before[0]], 'top')
      await click(dialogButton('移除歌单'))
      await wait('document.body.innerText.includes("歌单已变更，请检查后再试") && !document.querySelector("[data-lx-modal] .animated")')
      assert.equal((await db.getListMusics(fresh.id)).length, 3)
      await click('document.querySelector("[data-lx-modal] footer button")')
      await wait(`!document.querySelector("[data-lx-modal]") && ${collected} && !${collected}.ariaBusy`)
      await click(collected)
      await wait(`${updateDialog}?.innerText.includes('3 首') && document.activeElement === ${dialogButton('保留本地歌单')}`)
      await click(dialogButton('移除歌单'))
      await wait(`!${updateDialog} && ${collectButton} && document.body.innerText.includes('已取消收藏并移除歌单')`)
      assert.ok(!(await db.getAllUserList()).some(list => list.id === fresh.id))
      assert.deepEqual(await db.getListMusics(fresh.id), [])
      assert.deepEqual(await db.getListMusics(local.id), kept)
      await js("location.hash = '/list'")
      await wait('document.querySelector("#my-list") && new URLSearchParams(location.hash.split("?")[1]).get("id") === "default"')
      assert.ok(await js('document.querySelector(\'#my-list [aria-label="试听列表"][aria-selected="true"]\') != null'))
      console.log('PASS playlist detach, recollect and removal preserve local changes')
      return
    }
    await js(`
      window.input = document.querySelector('#toolbar input')
      window.nav = path => [...document.querySelectorAll('#left a')].find(a => { const h = a.getAttribute('href'); return h === '#' + path || h?.startsWith('#' + path + '?') })
      window.query = () => new URLSearchParams(location.hash.split('?')[1])
      window.text = () => document.querySelector('#view').innerText
      window.songs = () => document.querySelector('#view .list')?.parentElement
      window.option = text => [...document.querySelectorAll('#search-options [role=option]')].find(li => li.innerText.includes(text))
      window.listScroll = () => [...document.querySelectorAll('#view .scroll')].find(el => el.querySelector('h4'))
      window.backButton = () => document.querySelector('#toolbar [role=group] > button:first-child')
      window.forwardButton = () => document.querySelector('#toolbar [role=group] > button:nth-child(2)')
      window.refreshButton = () => document.querySelector('#toolbar [role=group] > button:nth-child(3)')
      window.visibleTip = () => document.querySelector('body > [role=presentation]')?.textContent.trim() || ''
      window.songTitle = () => document.querySelector('#view .list-item .name > .name')
      window.rowHeart = index => document.querySelectorAll('#view .list-item')[index]?.querySelector('[data-netease-like]')
      window.submit = text => {
        input.focus()
        input.value = text
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      }
      window.pickSource = id => {
        const source = document.querySelector('#view select')
        source.value = id
        source.dispatchEvent(new Event('change'))
      }
      window.countReq = part => window.requests.filter(u => u.includes(part)).length
      window.rawClick = el => el.click()
      true
    `)

    // ——— 首次启动边界与排行榜刷新 ———
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v1 p1")')
    await wait('rowHeart(0)?.ariaLabel === i18n.t("likes_unmatched")')
    assert.ok(await js('document.querySelector("#view .thead > span:last-child").textContent === i18n.t("list__like") && [...document.querySelectorAll("#view .list-item")].every((_, i) => !!rowHeart(i))'))
    await require('./song-table.cjs')({ js, wait, key, capture: cap, wc }, 'rank')
    assert.equal(await js('document.activeElement === input'), false, '默认启动时不聚焦搜索框')
    // 单曲和批量收藏到本地，只有目标列表已写入时才给成功反馈。
    const songNotice = 'document.body.innerText.includes("歌曲已收藏")'
    const songTarget = 'document.querySelector(\'[data-lx-modal] button[aria-label="把该歌曲收藏到「我的收藏」"]\')'
    const openSongTargets = 'tableRow().querySelector("[aria-label=加入歌单]").click()'
    const modalReady = '!document.querySelector("[data-lx-modal] .animated")'
    failLookup = true
    await js(openSongTargets)
    await wait(`document.body.innerText.includes("无法查看哪些列表已收录这首歌") && ${modalReady}`)
    assert.equal(await js(songNotice), false)
    await click('document.querySelector("[data-lx-modal] footer button")')
    await wait('!document.querySelector("[data-lx-modal]")')
    failLookup = false
    await js(openSongTargets)
    await wait(`${songTarget} && !${songTarget}.disabled && ${modalReady}`)
    failAdd = true
    await click(songTarget)
    await wait(`document.body.innerText.includes("收藏失败") && ${modalReady}`)
    assert.equal(await js(songNotice), false)
    await click('document.querySelector("[data-lx-modal] footer button")')
    await wait(`!document.querySelector("[data-lx-modal] footer") && !${songTarget}.disabled`)
    failAdd = false
    const previousAttempts = addAttempts
    await js(`${songTarget}.click(); ${songTarget}.click(); true`)
    await wait(`!document.querySelector("[data-lx-modal]") && ${songNotice}`)
    assert.equal(addAttempts, previousAttempts + 1)
    assert.equal((await global.lx.worker.dbService.getListMusics('love')).length, 1)
    await cap(wc, 'song-collected')
    await js(openSongTargets)
    const marked = 'document.querySelector(\'[data-lx-modal] button[aria-label="我的收藏"][aria-description="已收藏"]\')'
    await wait(`${marked}?.disabled && ${modalReady}`)
    assert.equal(await js(`${marked}.querySelector("use").href.baseVal`), '#icon-collected')
    const otherTarget = 'document.querySelector(\'[data-lx-modal] button[aria-label="把该歌曲收藏到「试听列表」"]\')'
    assert.ok(await js(`!${songNotice} && !${otherTarget}.disabled`))
    await cap(wc, 'song-targets')
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    await js(`${otherTarget}.dispatchEvent(new KeyboardEvent('keydown', { key: '${modifier}', bubbles: true }))`)
    await click(otherTarget)
    await js(`document.body.dispatchEvent(new KeyboardEvent('keyup', { key: '${modifier}', bubbles: true }))`)
    await wait(`${songNotice} && document.querySelectorAll('[data-lx-modal] button[aria-description="已收藏"]:disabled').length === 2`)
    assert.equal((await global.lx.worker.dbService.getListMusics('default')).length, 1)
    await click('document.querySelector("[data-lx-modal] header button")')
    await wait('!document.querySelector("[data-lx-modal]")')
    await js(`
      for (const row of [...document.querySelectorAll('#view .list-item')].slice(0, 2)) {
        row.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }))
      }
      tableRow().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 240, clientY: 155 }))
    `)
    await wait('rowMenu() && menuLabels().includes("加入歌单（2 首）") && getComputedStyle(rowMenu()).opacity === "1"')
    await click('rowMenu().querySelector(\'[aria-label="加入歌单（2 首）"]\')')
    const batchTarget = 'document.querySelector(\'[data-lx-modal] button[aria-label="把这些歌曲收藏到「我的收藏」"]\')'
    await wait(`${batchTarget} && ${modalReady}`)
    await click(batchTarget)
    await wait(`!document.querySelector("[data-lx-modal]") && ${songNotice}`)
    assert.equal((await global.lx.worker.dbService.getListMusics('love')).length, 2)
    assert.deepEqual(likeWrites, [])
    assert.equal(await js('document.querySelectorAll("#view .list-item.active").length'), 0)
    await wait(`!${songNotice}`, 60)
    console.log('PASS single and batch collection, multiple targets, duplicate prevention and read/write failures')
    assert.equal(await js('backButton().disabled'), true)
    assert.equal(await js('forwardButton().disabled'), true)
    assert.equal(await js('refreshButton().disabled'), false)
    assert.equal(await js('refreshButton().getAttribute("aria-label")'), '刷新')
    assert.equal(await js('refreshButton().getAttribute("title")'), null)
    assert.equal(await js('backButton().ariaLabel'), '没有可后退的页面')
    assert.equal(await js('forwardButton().ariaLabel'), '没有可前进的页面')
    assert.equal(await js('backButton().hasAttribute("title") || forwardButton().hasAttribute("title")'), false)
    const searchButton = 'document.querySelector("#toolbar button[aria-label=搜索]")'
    assert.equal(await js(searchButton + '.getAttribute("title")'), null)
    assert.equal(await js('input.getAttribute("aria-label")'), '搜索')
    for (const target of ['input', searchButton, 'refreshButton()', 'nav("/leaderboard")', 'document.querySelector("#player [aria-label=下一首]")']) {
      await assertNoTip(target)
    }
    await assertNoTip('nav("/songList/list")')
    await assertNoTip('nav("/list")')
    const volumeButton = 'document.querySelector("#player button[aria-label^=当前音量]")'
    const volumeValue = (await js(volumeButton + '.getAttribute("aria-label")')).split('：').at(-1)
    await assertNoTip(volumeButton)
    await wait('document.getElementById("player__volume_mute").closest(\'[aria-hidden="false"]\')?.innerText.includes(' + JSON.stringify(volumeValue) + ')')
    await cap(wc, 'tooltip-volume')
    await assertNoTip('document.querySelector("#player button[aria-label*=桌面歌词]")')
    await assertNoTip('document.querySelector("#player [aria-label^=播放详情页]")')
    await assertNoTip('document.querySelector("#player button[aria-expanded]:not([data-queue-trigger])")')
    await hover('document.querySelector("button[aria-label=单曲循环播放]")')
    await wait('visibleTip() === "单曲循环播放"')
    await assertNoTip('input')
    await cap(wc, 'tooltip-search-suppressed')
    const initialHash = await js('location.hash')
    await click('nav("/leaderboard")')
    await delay(200)
    assert.equal(await js('location.hash'), initialHash, '再次点击当前侧栏栏目不新增历史')
    assert.equal(await js('backButton().disabled'), true)

    await js('songs().scrollTop = 800; document.querySelector("#view ul.scroll").scrollTop = 50')
    const rankBefore = await js('countReq("/rank/song")')
    await js('window.__state.rankVersion = 2')
    await click('refreshButton()')
    await wait('text().includes("榜单 v2 p1") && !refreshButton().disabled && refreshButton().getAttribute("aria-busy") === null')
    assert.equal(await js('countReq("/rank/song")'), rankBefore + 1, '刷新排行榜确实重新请求了当前页')
    assert.equal(await js('query().get("boardId")'), 'kg__8888')
    assert.equal(await js('query().get("page")'), '1')
    await cap(wc, 'leaderboard-refreshed')

    // ——— 工具栏前进后退与 replace 语义 ———
    await js('submit("词A")')
    await wait('location.hash.startsWith("#/search") && query().get("text") === "词A" && text().includes("词A的歌 v1")')
    assert.equal(await js('songTitle().getAttribute("aria-label")'), '词A的歌 v1')
    assert.ok(await js('songTitle().clientWidth >= songTitle().scrollWidth'))
    await assertNoTip('songTitle()')
    await js('songTitle().style.maxWidth = "30px"')
    await wait('songTitle().scrollWidth > songTitle().clientWidth')
    await hover('songTitle()')
    await wait('visibleTip() === songTitle().textContent.trim()')
    await cap(wc, 'tooltip-clipped-song')
    await js('songTitle().style.removeProperty("max-width")')
    const clearButton = 'document.querySelector("#toolbar button[aria-label=清空搜索框]")'
    assert.equal(await js(clearButton + '.getAttribute("title")'), null)
    await assertNoTip(clearButton)
    assert.equal(await js('backButton().disabled'), false)
    assert.equal(await js('backButton().getAttribute("title")'), null)
    assert.equal(await js('forwardButton().disabled'), true)
    await click('backButton()')
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')
    assert.equal(await js('forwardButton().disabled'), false)
    await wait('songs().scrollTop === 800 && document.querySelector("#view ul.scroll").scrollTop === 50')
    await cap(wc, 'leaderboard-restored')
    await click('forwardButton()')
    await wait('location.hash.startsWith("#/search") && query().get("text") === "词A" && text().includes("词A的歌 v1")')
    await click('backButton()')
    await wait('location.hash.startsWith("#/leaderboard")')
    await click('nav("/setting")')
    await wait('location.hash.startsWith("#/setting")')
    assert.equal(await js('forwardButton().disabled'), true, '另开页面后原前进路径失效')
    await click('backButton()')
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')

    // ——— 嵌套搜索：换词、切类型、翻页、进详情后逐级后退/前进 ———
    // 首次打开歌单时即模拟补查失败，避免重返同一歌单时已命中成功缓存。
    await js('window.__state.failMatch = true')
    await js('submit("词A")')
    await wait('query().get("text") === "词A" && text().includes("词A的歌 v1")')
    await click('document.querySelector("#view [role=tab][aria-label=歌单]")')
    await wait('query().get("type") === "songlist" && text().includes("测试歌单 v1")')
    // 无效地址直接占位。主图、备用图依次失败后也要移除破图，不循环请求。
    await wait('listScroll().querySelectorAll("li > div:first-child > svg").length === 15')
    assert.deepEqual(coverRequests, ['https://cover.invalid/main.jpg', 'https://cover.invalid/backup.jpg'])
    assert.equal(await js('!!listScroll().querySelector("img")'), false)
    await js('[...document.querySelectorAll("#view button")].find(b => b.innerText === "2").click()')
    await wait('query().get("page") === "2" && text().includes("测试歌单 v1")')
    await click('document.querySelector("#view h4")')
    await wait('location.hash.startsWith("#/songList/detail") && text().includes("测试详情 v1")')
    assert.equal(await js('query().has("picUrl")'), false)
    assert.ok(await js('!!document.querySelector("#view h3").parentElement.previousElementSibling.querySelector("svg")'))
    assert.equal(await js('performance.getEntriesByType("resource").some(e => e.initiatorType === "img" && e.name.endsWith("?n=1"))'), false)
    const description = 'document.querySelector("#view h3").nextElementSibling'
    await wait(description + '.scrollHeight > ' + description + '.clientHeight')
    await hover(description)
    await wait('visibleTip() === ' + description + '.textContent.trim()')
    assert.equal(await js('backButton().disabled'), false)
    await js('submit("词B")')
    await wait('location.hash.startsWith("#/search") && query().get("text") === "词B" && query().get("type") === "songlist" && query().get("page") === "1"')
    await wait('text().includes("测试歌单 v1 词B") && !refreshButton().disabled')
    await click('backButton()')
    await wait('location.hash.startsWith("#/songList/detail") && text().includes("测试详情 v1")')
    await click('backButton()')
    await wait('location.hash.startsWith("#/search") && query().get("text") === "词A" && query().get("type") === "songlist" && query().get("page") === "2" && text().includes("测试歌单 v1 词A")')
    await click('backButton()')
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')
    await wait('songs().scrollTop === 800 && document.querySelector("#view ul.scroll").scrollTop === 50')
    await cap(wc, 'nested-back-board')

    // ——— 搜索刷新：部分失败、单平台失败保留旧数据、重试与忙碌/竞态 ———
    await js('submit("刷新词")')
    await wait('location.hash.startsWith("#/search") && query().get("text") === "刷新词" && query().get("type") === "songlist"')
    await click('document.querySelector("#view [role=tab][aria-label=歌曲]")')
    await wait('query().get("type") === "music" && text().includes("刷新词的歌 v1")')
    await wait('text().includes("部分平台搜索失败，结果可能不完整")')
    assert.equal(await js('refreshButton().disabled'), false)

    const searchPart = 'all=' + encodeURIComponent('刷新词')
    const searchCalls = await js(`countReq(${JSON.stringify(searchPart)})`)
    await js('window.__state.searchVersion = 2')
    await click('refreshButton()')
    await wait('text().includes("刷新词的歌 v2") && !refreshButton().disabled')
    assert.equal(await js(`countReq(${JSON.stringify(searchPart)})`), searchCalls + 1, '刷新聚合搜索会重新请求')
    await wait('text().includes("部分平台刷新失败，结果可能不完整")')
    await cap(wc, 'search-refresh-partial')

    await js('pickSource("kw")')
    await wait('query().get("source") === "kw" && text().includes("刷新词的歌 v2") && !text().includes("部分平台刷新失败")')
    assert.equal(await js('refreshButton().disabled'), false)
    let singleCalls = await js(`countReq(${JSON.stringify(searchPart)})`)
    await js('window.__state.searchVersion = 3')
    await click('refreshButton()')
    await wait('text().includes("刷新词的歌 v3") && !refreshButton().disabled')
    assert.equal(await js(`countReq(${JSON.stringify(searchPart)})`), singleCalls + 1)

    await js('window.__state.failSearch = true')
    await click('refreshButton()')
    await wait('text().includes("刷新失败，请稍后重试") && !refreshButton().disabled')
    assert.equal(await js('text().includes("刷新词的歌 v3")'), true, '刷新全部失败时保留旧列表')
    await wait('!!findButton("重试")')
    await cap(wc, 'search-refresh-failed')
    await js('window.__state.failSearch = false; window.__state.searchVersion = 4')
    await click('findButton("重试")')
    await wait('text().includes("刷新词的歌 v4") && !findButton("重试") && !refreshButton().disabled')

    // 忙碌中重复点击只发起一次请求，旧列表保持可见；关闭后立即可重试。
    singleCalls = await js(`countReq(${JSON.stringify(searchPart)})`)
    await js('window.__state.searchVersion = 5; window.__state.holdSearch = 1')
    await click('refreshButton()')
    await wait('refreshButton().disabled && refreshButton().getAttribute("aria-busy") === "true" && refreshButton().getAttribute("aria-label") === "正在刷新"')
    assert.equal(await js('refreshButton().getAttribute("title")'), null)
    assert.equal(await js('text().includes("刷新词的歌 v4")'), true)
    await js('refreshButton().click()')
    await delay(150)
    assert.equal(await js(`countReq(${JSON.stringify(searchPart)})`), singleCalls + 1, '一次刷新期间只接受一次操作')
    assert.equal(await js('window.__pendingSearch.length'), 1)
    await js('window.__pendingSearch.shift()()')
    await wait('text().includes("刷新词的歌 v5") && !refreshButton().disabled && refreshButton().getAttribute("aria-busy") === null')
    await cap(wc, 'search-refreshed')

    // 刷新中换关键词：旧响应晚到后不得覆盖新查询、提示或忙碌状态。
    await js('window.__state.searchVersion = 6; window.__state.holdSearch = 1')
    await click('refreshButton()')
    await wait('refreshButton().getAttribute("aria-busy") === "true"')
    await js('window.__state.searchVersion = 7; submit("并发新词")')
    await wait('query().get("text") === "并发新词" && text().includes("并发新词的歌 v7") && !refreshButton().disabled')
    await js('window.__pendingSearch.shift()()')
    await delay(250)
    assert.equal(await js('query().get("text")'), '并发新词')
    assert.equal(await js('text().includes("并发新词的歌 v7") && !text().includes("刷新词的歌 v6")'), true, '旧刷新响应不得覆盖新查询')
    assert.equal(await js('refreshButton().getAttribute("aria-busy") === null && !refreshButton().disabled'), true)

    // 换词尚未返回时离开再后退，不能用上一个词的行冒充命中缓存。
    await js('window.__state.holdSearch = 1; submit("慢查询")')
    await wait('window.__pendingSearch.length === 1 && refreshButton().disabled')
    await click('nav("/setting")')
    await wait('location.hash.startsWith("#/setting")')
    await click('backButton()')
    await wait('query().get("text") === "慢查询"')
    await js('window.__pendingSearch.shift()()')
    await wait('text().includes("慢查询的歌 v7") && !refreshButton().disabled')
    await cap(wc, 'search-reentered')

    // 在单平台第 2 页通过歌曲菜单换词，沿用筛选并回到第 1 页。
    await click('findButton("2")')
    await wait('query().get("page") === "2" && !refreshButton().disabled')
    const row = await hover('document.querySelector("#view .list-item .num")')
    wc.sendInputEvent({ type: 'mouseDown', ...row, button: 'right', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', ...row, button: 'right', clickCount: 1 })
    await click('document.querySelector(\'[role="toolbar"][aria-hidden="false"] [aria-label="搜索"]\')')
    await wait('query().get("text") === "慢查询的歌 v7 慢查询" && !refreshButton().disabled')
    assert.equal(await js('query().get("source")'), 'kw')
    assert.equal(await js('query().get("type")'), 'music')
    assert.equal(await js('query().get("page")'), '1')
    await cap(wc, 'search-from-row')

    // 无关键词的搜索空白页禁用刷新。
    await click('document.querySelector("#toolbar button[aria-label=清空搜索框]")')
    await wait('location.hash.startsWith("#/search") && !query().get("text")')
    assert.equal(await js('refreshButton().disabled'), true)
    assert.equal(await js('refreshButton().getAttribute("aria-label")'), '当前页面无法刷新')
    assert.equal(await js('refreshButton().getAttribute("title")'), null)

    // ——— 在线歌单列表与详情刷新 ———
    await click('nav("/songList/list")')
    await wait('location.hash.startsWith("#/songList/list") && text().includes("测试歌单 v1")')
    assert.equal(await js('refreshButton().disabled'), false)
    let listCalls = await js('countReq("wapi.kuwo.cn")')
    await js('window.__state.songListVersion = 2')
    await click('refreshButton()')
    await wait('text().includes("测试歌单 v2") && !refreshButton().disabled')
    assert.equal(await js('countReq("wapi.kuwo.cn")'), listCalls + 1)

    await js('window.__state.failSongList = true')
    await click('refreshButton()')
    await wait('text().includes("刷新失败，请稍后重试") && !refreshButton().disabled')
    assert.equal(await js('text().includes("测试歌单 v2")'), true, '歌单列表刷新失败时保留旧列表')
    await js('window.__state.failSongList = false; window.__state.songListVersion = 3')
    await click('findButton("重试")')
    await wait('text().includes("测试歌单 v3") && !findButton("重试") && !refreshButton().disabled')
    await cap(wc, 'songlist-refreshed')

    // 歌单列表第 2 页 → 详情 → 后退回到原页
    await js('[...document.querySelectorAll("#view button")].find(b => b.innerText === "2").click()')
    await wait('query().get("page") === "2" && text().includes("测试歌单 v3 p2") && !refreshButton().disabled')
    await js('listScroll().scrollTop = 220')
    await cap(wc, 'songlist-p2')
    await click(`[...listScroll().querySelectorAll("ul > li")].find(el => {
      const bounds = listScroll().getBoundingClientRect()
      const rect = el.getBoundingClientRect()
      return el.querySelector("h4") && rect.top >= bounds.top && rect.bottom <= bounds.bottom
    })`)
    await wait('location.hash.startsWith("#/songList/detail") && query().get("page") === "1" && text().includes("测试详情 v1")')
    assert.equal(await js('refreshButton().disabled'), false)
    await wait('text().includes("详情歌曲 v1 1")')
    await wait('rowHeart(0)?.ariaLabel === i18n.t("likes_match_failed") && rowHeart(1)?.ariaLabel === i18n.t("likes_match_failed")')
    await js('window.__state.failMatch = false')
    await click('rowHeart(0)')
    await wait('rowHeart(0).ariaPressed === "true"')
    await click('rowHeart(1)')
    await wait('rowHeart(1).ariaLabel === i18n.t("likes_unmatched")')
    assert.ok(await js('rowHeart(1).ariaDisabled === "true" && rowHeart(0).getBoundingClientRect().left === rowHeart(1).getBoundingClientRect().left'))
    await hover('input')
    await wait('!document.querySelector("#view [role=tooltip]")')
    await cap(wc, 'playlist-hearts')
    await click('rowHeart(1)')
    await wait('rowHeart(1).querySelector("[role=tooltip]")?.textContent === i18n.t("likes_unmatched")')
    assert.deepEqual(likeWrites, [])
    await cap(wc, 'playlist-unmatched')
    key('Escape')
    await wait('!document.querySelector("#view [role=tooltip]")')
    await require('./song-table.cjs')({ js, wait, key, capture: cap, wc }, 'playlist')
    let detailCalls = await js('countReq("nplserver.kuwo.cn")')
    await js('window.__state.detailVersion = 2')
    await click('refreshButton()')
    await wait('text().includes("测试详情 v2") && text().includes("详情歌曲 v2 1") && !refreshButton().disabled')
    assert.equal(await js('countReq("nplserver.kuwo.cn")'), detailCalls + 1)

    await js('window.__state.failDetail = true')
    await click('refreshButton()')
    await wait('text().includes("刷新失败，请稍后重试") && !refreshButton().disabled')
    assert.equal(await js('text().includes("测试详情 v2")'), true, '详情刷新失败时保留旧数据')
    await js('window.__state.failDetail = false; window.__state.detailVersion = 3')
    await click('findButton("重试")')
    await wait('text().includes("测试详情 v3") && text().includes("详情歌曲 v3 1") && !findButton("重试")')
    await cap(wc, 'songlist-detail-refreshed')

    // 收藏、失败重试、连续点击、取消与确认更新均使用真实列表 IPC 和数据库。
    await assertNoTip('findButton("播放全部")')
    await assertNoTip(collectButton)
    await js('window.__state.failDetail = true')
    await click(collectButton)
    await wait('document.body.innerText.includes("收藏失败，请稍后重试") && !document.querySelector("[data-lx-modal] .animated")')
    assert.ok(await js(`!${collectNotice} && !${collectionTrigger} && !${collectedLists}.length`))
    await click('document.querySelector("[data-lx-modal] footer button")')
    await wait(`!document.querySelector("[data-lx-modal]") && !${collectButton}.disabled`)
    await js(`window.__state.failDetail = false; window.__state.holdDetail = true; ${collectButton}.click(); ${collectButton}.click(); true`)
    await wait('window.__replyDetail && findButton("收藏中")?.disabled && findButton("收藏中").ariaBusy === "true"')
    assert.ok(await js(`!${collectionTrigger} && !${collectNotice} && !${collectedLists}.length`))
    await cap(wc, 'playlist-collecting')
    await js('window.__replyDetail()')
    await wait(`${collectedLists}.length === 1 && ${collectionTrigger} && ${collectNotice}`)
    assert.ok(await js(`${collected}?.querySelector("use")?.href.baseVal === "#icon-collected" && !${collectButton} && !${updateItem} && !${updateDialog}`))
    await cap(wc, 'playlist-collected')
    await assertNoTip(collectionTrigger)
    await wait(`!${collectNotice}`, 60)
    assert.ok(await js(`${collected} && !${collectionTrigger}.disabled`))
    const [collectedList] = await js(`${collectedLists}.map(({ id, sourceListId }) => ({ id, sourceListId }))`)
    const savedSongs = () => global.lx.worker.dbService.getListMusics(collectedList.id)
    const originalSongs = await savedSongs()
    assert.deepEqual(originalSongs.map(song => song.name), ['详情歌曲 v3 1', '详情歌曲 v3 2'])
    assert.deepEqual((await global.lx.worker.dbService.getSourceListSyncState(collectedList.id)).remoteIds, originalSongs.map(song => song.id))

    const manualSong = { ...originalSongs[0], id: 'kw_manual', name: '本地追加歌曲', meta: { ...originalSongs[0].meta, songId: 'manual' } }
    await global.lx.event_list.list_music_add(collectedList.id, [manualSong], 'top')
    await global.lx.event_list.list_music_remove(collectedList.id, [originalSongs[1].id])

    await assertNoTip(collected)
    await click(collected)
    await wait(`${updateDialog}?.ariaLabel === '取消收藏歌单「测试详情 v3」？' && document.activeElement === ${dialogButton('保留本地歌单')}`)
    assert.deepEqual(await js(`[...${updateDialog}.querySelectorAll('button')].map(button => button.innerText.trim())`), ['返回', '移除歌单', '保留本地歌单'])
    assert.ok(await js(`${updateDialog}.innerText.includes('2 首') && ${updateDialog}.innerText.includes('本地修改将丢失')`))
    await cap(wc, 'playlist-uncollect')
    await click(dialogButton('返回'))
    await wait(`!${updateDialog} && document.activeElement === ${collected}`)
    assert.deepEqual((await savedSongs()).map(song => song.name), ['本地追加歌曲', '详情歌曲 v3 1'])

    await click(collectionTrigger)
    await wait(`${collectionTrigger}.ariaExpanded === 'true' && document.activeElement === ${updateItem}`)
    assert.deepEqual(await js(`[...document.querySelectorAll('#view [role=menuitem]')].map(b => b.innerText.trim())`), ['更新…', '取消收藏…'])
    await assertNoTip(updateItem)
    await cap(wc, 'playlist-collection-menu')
    await click('document.querySelector("#view h3")')
    await wait(`!${updateItem} && ${collectionTrigger}.ariaExpanded === 'false'`)
    await js(`${collectionTrigger}.focus()`)
    key('Enter')
    await wait(`document.activeElement === ${updateItem}`)
    key('Down')
    await wait(`document.activeElement === ${removeItem}`)
    key('Escape')
    await wait(`!${updateItem} && document.activeElement === ${collectionTrigger}`)
    key('Enter')
    await wait(`document.activeElement === ${updateItem}`)
    key('Enter')
    await wait(`${updatePrompt} && ${collectionTrigger}.ariaBusy === 'true'`)
    await wait(`document.activeElement === ${dialogButton('合并')}`)
    assert.equal(await js(`${updateDialog}.ariaLabel`), '更新歌单「测试详情 v3」')
    assert.deepEqual(await js(`[...${updateDialog}.querySelectorAll('dt, dd')].map(el => el.innerText)`),
      ['覆盖', '以在线歌单为准，丢弃本地修改。', '合并', '同步在线歌单的增删，保留本地加歌、删歌和排序。'])
    assert.deepEqual(await js(`[...${updateDialog}.querySelectorAll('button')].map(button => button.innerText.trim())`), ['取消', '覆盖', '合并'])
    assert.equal(await js(hasFirstMergeTip), false, '新收藏的歌单不显示旧版提示')
    if (process.env.LX_SOURCE_SYNC_SHOT) fs.writeFileSync(process.env.LX_SOURCE_SYNC_SHOT, (await wc.capturePage()).toPNG())
    key('Tab')
    await wait(`document.activeElement === ${dialogButton('取消')}`)
    await click(dialogButton('取消'))
    await wait(`!${updateDialog} && document.activeElement === ${collectionTrigger} && !${collectionTrigger}.ariaBusy`)
    assert.equal(await js(collectNotice), false)
    assert.deepEqual((await savedSongs()).map(song => song.name), ['本地追加歌曲', '详情歌曲 v3 1'])

    await js('window.__state.detailVersion = 4')
    await openUpdate()
    await wait(`${updatePrompt} && document.activeElement === ${dialogButton('合并')}`)
    await click(dialogButton('合并'))
    await wait(`!${updateDialog} && !${collectionTrigger}.ariaBusy`)
    assert.equal(await js(collectNotice), false)
    assert.deepEqual((await savedSongs()).map(song => song.name), ['本地追加歌曲', '详情歌曲 v4 1', '详情歌曲 v4 2'])
    const mergedSnapshot = await global.lx.worker.dbService.getSourceListSyncState(collectedList.id)
    assert.deepEqual(mergedSnapshot.localAddedIds, [manualSong.id])
    assert.deepEqual(mergedSnapshot.localRemovedIds, [originalSongs[1].id])
    const savedLists = await global.lx.worker.dbService.getAllUserList()
    assert.deepEqual(savedLists.filter(list => list.source === 'kw' && list.sourceListId === collectedList.sourceListId).map(list => list.id), [collectedList.id])

    // 模拟恢复没有来源快照的旧歌单，首次合并后再从右键菜单更新。
    await global.lx.event_list.list_music_overwrite(collectedList.id, await savedSongs(), false, null)
    await openUpdate()
    await wait(`${updatePrompt} && document.activeElement === ${dialogButton('合并')}`)
    assert.equal(await js(hasFirstMergeTip), true)
    await cap(wc, 'playlist-first-merge')
    await click(dialogButton('合并'))
    await wait(`!${updateDialog} && !${collectionTrigger}.ariaBusy`)
    console.log('PASS song list collection')

    await click('backButton()')
    await wait('location.hash.startsWith("#/songList/list") && query().get("page") === "2" && text().includes("测试歌单 v3 p2")')
    await wait('listScroll().scrollTop === 220')
    const savedCards = 'listScroll().querySelectorAll(\'li svg[aria-label="已收藏"]\')'
    assert.equal(await js(`${savedCards}.length`), 1)
    await cap(wc, 'playlist-card-collected')
    await click('forwardButton()')
    await wait(`${collectionTrigger} && !${collectionTrigger}.disabled && ${collected}`)
    assert.equal(await js(collectNotice), false, '返回已收藏歌单时不重复提示')
    await click('backButton()')
    await wait('location.hash.startsWith("#/songList/list") && listScroll()?.scrollTop === 220')
    await click('backButton()')
    await wait('location.hash.startsWith("#/search") && !query().get("text")')
    await click('backButton()')
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')

    // 本地列表、下载、设置没有在线可刷新内容。
    await click('nav("/list")')
    await wait('location.hash.startsWith("#/list") && document.querySelector("#my-list")')
    assert.equal(await js('refreshButton().disabled'), true)
    assert.equal(await js('refreshButton().getAttribute("aria-label")'), '当前页面无法刷新')

    // 我的列表右键和列表更新管理使用相同的选择弹窗，选择覆盖会重置本地调整。
    const localListItem = 'document.querySelector(\'#my-list .user-list[aria-label="测试详情 v3"]\')'
    const listPoint = await hover(localListItem)
    wc.sendInputEvent({ type: 'mouseDown', ...listPoint, button: 'right', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', ...listPoint, button: 'right', clickCount: 1 })
    await click('document.querySelector(\'[role="toolbar"][aria-hidden="false"] [aria-label="更新…"]\')')
    await wait(`!!${updateDialog} && document.activeElement === ${dialogButton('合并')}`)
    assert.equal(await js(hasFirstMergeTip), false, '首次合并成功后不再提示')
    key('Escape')
    await wait(`!${updateDialog}`)
    assert.deepEqual((await savedSongs()).map(song => song.name), ['本地追加歌曲', '详情歌曲 v4 1', '详情歌曲 v4 2'])

    await click('document.querySelector(\'button[aria-label="列表更新管理"]\')')
    const updateButton = 'document.querySelector(\'[data-lx-modal] button[aria-haspopup="dialog"]\')'
    await wait(`${updateButton}?.innerText === "更新…" && !${updateButton}.ariaBusy && !${updateButton}.closest('[data-lx-modal]').querySelector('.animated')`)
    await cap(wc, 'list-update-actions')
    await js('window.__state.detailVersion = 5')
    await click(updateButton)
    await wait(`!!${updateDialog} && document.activeElement === ${dialogButton('合并')}`)
    await click(dialogButton('覆盖'))
    await wait(`!${updateDialog} && !${updateButton}.ariaBusy`)
    assert.deepEqual((await savedSongs()).map(song => song.name), ['详情歌曲 v5 1', '详情歌曲 v5 2'])
    const overwrittenSnapshot = await global.lx.worker.dbService.getSourceListSyncState(collectedList.id)
    assert.deepEqual(overwrittenSnapshot.localAddedIds, [])
    assert.deepEqual(overwrittenSnapshot.localRemovedIds, [])
    await global.lx.event_list.list_music_add(collectedList.id, [manualSong], 'top')
    const autoUpdateCheckbox = 'document.querySelector(\'[role="checkbox"][aria-label="自动更新"]\')'
    await click(autoUpdateCheckbox)
    await wait(`${autoUpdateCheckbox}.getAttribute('aria-checked') === 'true'`)
    await click('document.querySelector(\'[data-lx-modal] button[aria-label="关闭"]\')')
    await wait(`!${updateButton}`)
    console.log('PASS all manual source list update entries')

    // 同一酷我歌单在搜索页只有数字 ID，浏览页带 digest-8 前缀。
    await js(`window.__state.savedPlaylistId = ${Number(collectedList.sourceListId.split('__')[1])}; submit("已收歌单")`)
    await wait('query().get("text") === "已收歌单" && query().get("type") === "music"')
    await click('document.querySelector("#view [role=tab][aria-label=歌单]")')
    await wait(`listScroll() && ${savedCards}.length === 1`)
    await cap(wc, 'search-card-collected')
    await click(`${savedCards}[0].closest("li").querySelector("h4")`)
    await wait(`location.hash.startsWith("#/songList/detail") && ${collectionTrigger} && !${collectionTrigger}.disabled`)
    assert.ok(await js(`${collected} && !${collectNotice} && !${collectButton}`))
    await openUpdate()
    await wait(`${updatePrompt} && document.activeElement === ${dialogButton('合并')}`)
    key('Escape')
    await wait(`!${updateDialog}`)
    await click('backButton()')
    await wait(`listScroll() && ${savedCards}.length === 1`)
    await click('document.querySelector("#view [role=tab][aria-label=歌曲]")')
    await wait('query().get("type") === "music" && !refreshButton().disabled')
    await click('document.querySelector("#toolbar button[aria-label=清空搜索框]")')
    await wait('!query().get("text")')
    console.log('PASS saved playlist cards and search alias')

    // 排行榜页头和右键菜单必须指向各自的榜单，连续点击只写入一次完整榜单。
    await click('nav("/leaderboard")')
    await wait('text().includes("榜单 v2 p1") && findButton("收藏") && !findButton("收藏").disabled')
    await js('document.querySelector("#view ul.scroll").scrollTop = 0')
    const boardRow = name => `document.querySelector('#view li[aria-label="${name}"]')`
    const boardMenu = name => `document.querySelector('[role=toolbar][aria-hidden=false] [aria-label="${name}"]')`
    const openBoardMenu = async name => {
      const point = await hover(boardRow(name))
      wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'right', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'right', clickCount: 1 })
      await wait(`!!${boardMenu('播放全部')}`)
    }
    const boardNotice = 'document.body.innerText.includes("榜单已收藏")'
    const savedBoard = id => `lxData.userLists.find(item => item.sourceListId === "board__kg__${id}")`
    await assertNoTip('findButton("播放全部")')
    await assertNoTip(collectButton)
    const beforeCollect = await js('countReq("/rank/song")')
    await js(`window.__state.holdRank = true; ${collectButton}.click(); ${collectButton}.click(); true`)
    await wait('window.__replyRank && findButton("收藏中")?.disabled')
    await openBoardMenu('TOP500')
    await wait(`${boardMenu('收藏中')}?.ariaDisabled === 'true'`)
    assert.ok(await js(`!${boardNotice} && !${savedBoard(8888)}`))
    await js('window.__replyRank()')
    await wait(`${boardNotice} && ${collectionTrigger} && ${boardMenu('更新…')} && ${collected}`)
    assert.equal(await js('countReq("/rank/song")'), beforeCollect + 2)
    assert.ok(await js(`!${boardMenu('收藏')} && ${boardRow('TOP500')}.querySelector('svg[aria-label="已收藏"]') != null`))
    const boardId = await js(`${savedBoard(8888)}.id`)
    assert.equal((await global.lx.worker.dbService.getListMusics(boardId)).length, 200)
    key('Escape')
    await wait(`!${boardMenu('更新…')}`)
    await cap(wc, 'board-collected')
    await openUpdate()
    await wait(`${updateDialog}?.ariaLabel === '更新榜单「TOP500」' && document.activeElement === ${dialogButton('合并')}`)
    assert.ok(await js(`!${boardNotice} && ${updateDialog}.innerText.includes("以在线榜单为准")`))
    await cap(wc, 'board-update')
    key('Escape')
    await wait(`!${updateDialog} && document.activeElement === ${collectionTrigger}`)
    await openBoardMenu('飙升榜')
    await click(boardMenu('收藏'))
    await wait(`${boardNotice} && ${savedBoard(6666)} && ${boardRow('飙升榜')}.querySelector('svg[aria-label="已收藏"]')`)
    assert.equal(await js('query().get("boardId")'), 'kg__8888')
    await openBoardMenu('飙升榜')
    await cap(wc, 'board-menu-collected')
    await click(boardMenu('取消收藏…'))
    await wait(`${updateDialog}?.ariaLabel === '取消收藏榜单「飙升榜」？' && document.activeElement === ${dialogButton('保留本地歌单')}`)
    key('Escape')
    await wait(`!${updateDialog} && ${savedBoard(6666)} && query().get("boardId") === "kg__8888"`)
    await openBoardMenu('飙升榜')
    await click(boardMenu('更新…'))
    await wait(`${updateDialog}?.ariaLabel === '更新榜单「飙升榜」' && document.activeElement === ${dialogButton('合并')}`)
    await click(dialogButton('合并'))
    await wait(`!${updateDialog} && !${boardNotice}`)
    await click(boardRow('飙升榜'))
    await wait(`query().get("boardId") === "kg__6666" && ${collectionTrigger} && !${collectionTrigger}.ariaBusy && !${collectionTrigger}.disabled`)
    await click(collectionTrigger)
    await click(removeItem)
    await wait(`${updateDialog}?.ariaLabel === '取消收藏榜单「飙升榜」？' && document.activeElement === ${dialogButton('保留本地歌单')}`)
    await click(dialogButton('移除歌单'))
    await wait(`!${updateDialog} && ${collectButton} && !${boardRow('飙升榜')}.querySelector('svg') && !${savedBoard(6666)}`)
    assert.equal((await global.lx.worker.dbService.getListMusics(boardId)).length, 200)
    await click(boardRow('TOP500'))
    await wait(`${collectionTrigger} && !${collectionTrigger}.disabled && !${boardNotice}`)
    console.log('PASS chart collection, context menu and update')

    await click('nav("/setting")')
    await wait('location.hash.startsWith("#/setting") && document.querySelector("#view")')
    assert.equal(await js('refreshButton().disabled'), true)
    await assertNoTip('document.querySelector("#view [role=radio][aria-label]")')
    await click('document.querySelector("#view [role=tab][aria-label=播放设置]")')
    const helpIcon = 'document.querySelector("#view .help-icon[data-tip]")'
    await hover(helpIcon)
    await wait('visibleTip() === ' + helpIcon + '.getAttribute("aria-label")')
    await cap(wc, 'tooltip-setting-help')
    await click('document.querySelector("#view [role=tab][aria-label=下载设置]")')
    const savePath = 'document.querySelector("#view [aria-label=点击打开当前路径]")'
    const previousPath = await js('lxData.appSetting["download.savePath"]')
    await js('lxData.appSetting["download.savePath"] = "/Music"')
    await assertNoTip(savePath)
    await hover('document.querySelector("#view [role=tab][aria-label=下载设置]")')
    await js('lxData.appSetting["download.savePath"] = "/Music".repeat(40)')
    await wait(savePath + '.scrollWidth > ' + savePath + '.clientWidth')
    await hover(savePath)
    await wait('visibleTip() === lxData.appSetting["download.savePath"]')
    await cap(wc, 'tooltip-clipped-path')
    await js('lxData.appSetting["download.savePath"] = ' + JSON.stringify(previousPath))
    await click('document.querySelector("#view [role=tab][aria-label=基本设置]")')

    // ——— 截图验收（设置 LX_TOOLBAR_SHOTS 时）：尺寸 / 主题 / 语言 / 窗口按钮位置 ———
    if (process.env.LX_TOOLBAR_SHOTS) {
      const win = BrowserWindow.fromWebContents(wc)
      const themes = require('../src/common/theme/index.json')
      const applyTheme = id => {
        const theme = themes.find(t => t.id === id).config
        return js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); true')
      }
      const setSize = async(w, h) => { win.setContentSize(w, h); await delay(500) }
      const assertNoOverflow = async() => {
        assert.ok(await js('document.querySelector("#toolbar").scrollWidth <= document.querySelector("#toolbar").clientWidth'))
        assert.ok(await js('document.querySelector("#view").scrollWidth <= document.querySelector("#view").clientWidth'))
      }
      const overlayInViewport = async() => {
        return js(`(() => {
          const box = document.querySelector('#search-options')?.parentElement
          if (!box) return false
          const r = box.getBoundingClientRect()
          return r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5 && r.width >= 300
        })()`)
      }

      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')
      for (const [w, h, name] of [[828, 540, 'narrow'], [1114, 718, 'default'], [1700, 1070, 'large']]) {
        await setSize(w, h)
        await assertNoOverflow()
        if (name === 'narrow') {
          for (const lang of ['zh-tw', 'ko-kr', 'en-us', 'zh-cn']) {
            await js('i18n.setLanguage(' + JSON.stringify(lang) + ')')
            await wait('!input.value && input.placeholder === i18n.t("search__placeholder")')
            const { needed, available } = await js(`(() => {
              const style = getComputedStyle(input)
              const placeholder = getComputedStyle(input, '::placeholder')
              const ctx = document.createElement('canvas').getContext('2d')
              ctx.font = placeholder.fontSize + ' ' + placeholder.fontFamily
              return {
                needed: ctx.measureText(input.placeholder).width,
                available: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
              }
            })()`)
            assert.ok(needed <= available, lang + ' 搜索提示宽度 ' + needed + ' 超出可用宽度 ' + available)
            if (lang !== 'zh-cn') await cap(wc, 'placeholder-' + lang)
          }
        }
        await cap(wc, 'leaderboard-light-' + name)
      }
      await setSize(1114, 718)
      await applyTheme('black')
      await delay(300)
      await cap(wc, 'leaderboard-dark-default')
      await js('i18n.setLanguage("en-us"); true')
      await delay(300)
      await cap(wc, 'leaderboard-dark-en')
      await js('i18n.setLanguage("zh-cn"); true')
      await js('lxData.appSetting["common.controlBtnPosition"] = "right"; true')
      await delay(400)
      await cap(wc, 'leaderboard-buttons-right')
      await js('lxData.appSetting["common.controlBtnPosition"] = "left"; true')
      await delay(300)
      await applyTheme('green')
      await delay(200)

      await js('lxData.appSetting["search.isShowHistorySearch"] = true; lxData.appSetting["search.isShowHotSearch"] = true')
      await js('submit("毛不易")')
      await wait('query().get("text") === "毛不易" && text().includes("毛不易的歌")')
      await js('submit("周杰伦")')
      await wait('query().get("text") === "周杰伦"')
      await click('backButton()')
      await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')
      await setSize(828, 540)
      await click('input')
      await wait('document.querySelector("#search-options") && document.querySelector("#search-options [role=option]")')
      assert.equal(await js('input.value'), '周杰伦', '回到发起页后聚焦输入框恢复已保留的关键词')
      assert.equal(await js('document.activeElement === input'), true)
      assert.equal(await overlayInViewport(), true, '窄窗口的候选浮层必须留在窗口内')
      await cap(wc, 'shortcuts-narrow-light')
      await setSize(1114, 718)
      assert.equal(await overlayInViewport(), true, '默认窗口的候选浮层必须留在窗口内')
      await cap(wc, 'shortcuts-default-light')
      await setSize(828, 540)
      await applyTheme('black')
      await delay(250)
      await cap(wc, 'shortcuts-narrow-dark')
      await js('i18n.setLanguage("en-us"); true')
      await delay(250)
      await cap(wc, 'shortcuts-narrow-dark-en')
      await js('i18n.setLanguage("zh-cn"); true')
      await applyTheme('green')
      await delay(200)

      await js('submit("周杰伦")')
      await wait('location.hash.startsWith("#/search") && query().get("text") === "周杰伦" && text().includes("周杰伦的歌")')
      await assertNoOverflow()
      await cap(wc, 'search-results-narrow-light')
      const inputLeft = await js('document.querySelector("#toolbar input").getBoundingClientRect().left')
      await js('lxData.appSetting["common.isAgreePact"] = false; true')
      await delay(200)
      assert.equal(await js('document.querySelector("#toolbar input").getBoundingClientRect().left'), inputLeft, '账户隐藏时左侧导航与搜索框位置不变')
      await js('lxData.appSetting["common.isAgreePact"] = true; true')
      await setSize(1114, 718)
      await js('i18n.setLanguage("en-us"); true')
      await delay(250)
      await cap(wc, 'search-results-default-en')
      await js('i18n.setLanguage("zh-cn"); true')
      await setSize(828, 540)
    }

    // ——— 输入法：组词提交后草稿同步，组词中的 Esc 不清空输入框 ———
    await click('nav("/leaderboard")')
    await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单 v2 p1")')
    await click('input')
    await wait('document.activeElement === input')
    await js('input.value = ""; input.dispatchEvent(new Event("input", { bubbles: true }))')
    await delay(80)
    await wc.debugger.sendCommand('Input.imeSetComposition', { text: 'zhoujielun', selectionStart: 10, selectionEnd: 10 })
    await wc.debugger.sendCommand('Input.insertText', { text: '周杰伦' })
    await wait('input.value === "周杰伦"')
    await wait('option("周杰伦 候选")')
    const candidate = 'option("周杰伦 候选").querySelector("span")'
    assert.equal(await js('option("周杰伦 候选").getAttribute("title")'), null)
    await assertNoTip(candidate)
    await js(candidate + '.style.maxWidth = "30px"')
    await wait(candidate + '.scrollWidth > ' + candidate + '.clientWidth')
    await hover(candidate)
    await wait('visibleTip() === ' + candidate + '.textContent.trim()')
    await js(candidate + '.style.removeProperty("max-width")')
    await assertNoTip('input')
    await js('input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }))')
    await delay(120)
    assert.equal(await js('input.value'), '周杰伦', '组词中的 Esc 不得触发全局清空')
    assert.equal(await js('document.activeElement === input'), true)
    key('Escape')
    await wait('!document.querySelector("#search-options")')
    assert.equal(await js('input.value'), '周杰伦')

    // 排行榜从非首页播放全部也要从第一首开始，并加载完整的两页。
    await js('[...document.querySelectorAll("#view button")].find(button => button.ariaLabel === i18n.t("pagination__page", { num: 2 })).click()')
    await wait('query().get("page") === "2" && text().includes("榜单 v2 p2") && !refreshButton().disabled')
    await click('findButton("播放全部")')
    await wait('lxData.playMusicInfo.listId === "temp" && lxData.playMusicInfo.musicInfo?.name === "榜单 v2 p1 1"')
    const queue = await global.lx.worker.dbService.getListMusics('temp')
    assert.equal(queue.length, 200)
    assert.equal(queue.at(-1).name, '榜单 v2 p2 100')
    console.log('PASS chart play all from second page')

    await delay(1200)
  }
  require('../dist/main.js')
}

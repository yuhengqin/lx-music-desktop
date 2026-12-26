// 先构建主进程和渲染进程，再运行 node tests/search-navigation.electron.cjs。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-search-'))
  try {
    const passes = ['first', 'browse', 'restart', 'results', 'interactions', 'popover', 'playlist-restart', 'songs']
    for (const pass of ['songs', 'cold-search'].includes(process.argv[2]) ? [process.argv[2]] : passes) {
      const run = require('node:child_process').spawnSync(require('electron'), [
        '--user-data-dir=' + dir, '--mute-audio', __filename, pass,
      ], { timeout: 30000, killSignal: 'SIGKILL', env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_SEARCH_DIR: dir }, stdio: 'inherit' })
      assert.equal(run.status, 0, run.error?.message ?? pass)
    }
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
} else {
  const dir = process.env.LX_SEARCH_DIR
  assert.ok(dir && path.basename(dir).startsWith('lx-search-') && dir === process.env.HOME)
  const pass = process.argv.at(-1)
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

  // 在挂载前为各平台提供本地响应，未匹配的请求走离线分支。
  function fixtures(coldSearch) {
    const { Writable, Readable } = require('node:stream')
    window.requests = []
    require('node:http').request = require('node:https').request = (opts, callback) => {
      const req = new Writable({ autoDestroy: false, write: (_, __, done) => done() })
      req.abort = () => req.destroy()
      req.on('finish', () => {
        const url = new URL(opts.path, 'https://' + (opts.hostname || opts.host))
        const host = url.hostname
        requests.push(host)
        let data
        if (host === 'tips.kuwo.cn') data = { WORDITEMS: [{ RELWORD: '许嵩' }, { RELWORD: '许巍' }] }
        if (host === 'hotword.kuwo.cn' && !window.failHot) {
          const words = window.hotWords ?? ['热门歌曲']
          data = { status: 'ok', tagvalue: words.map(key => ({ key })) }
        }
        if (host === 'search.kuwo.cn') {
          const text = url.searchParams.get('all')
          data = { TOTAL: '60', abslist: [{ MUSICRID: 'MUSIC_7', SONGNAME: text + '的歌', ARTIST: text, DURATION: '218', N_MINFO: 'level:standard,bitrate:128,format:mp3,size:3M' }] }
          if (url.searchParams.get('ft') === 'playlist') {
            const page = Number(url.searchParams.get('pn')) + 1
            const total = text === '分页恢复' ? '16' : '1'
            data = JSON.stringify({ TOTAL: total, abslist: [{ playlistid: 7, name: '测试歌单 p' + page, nickname: text, intro: '测试', songnum: 0, playcnt: 1 }] })
          }
        }
        if (host === 'nplserver.kuwo.cn') data = { result: 'ok', title: '测试详情', musiclist: [], rn: 100, total: 0, playnum: 0 }
        if (url.pathname.includes('/rank/song')) {
          data = { errcode: 0, data: { total: 200, info: Array.from({ length: 100 }, (_, i) => ({
            songname: '榜单歌曲 ' + i, audio_id: i + 1, hash: 'song' + i, authors: [{ author_name: '歌手' }], remark: '专辑', duration: 200,
            filesize: 1024, '320filesize': 0, sqfilesize: 0, filesize_high: 0,
          })) } }
        }
        if (window.songResponse) data = window.songResponse(url) ?? data
        if (!data) return req.destroy(new Error('offline'))
        const res = Readable.from([Buffer.from(JSON.stringify(data))])
        const respond = () => callback(Object.assign(res, { statusCode: 200, headers: { 'content-type': 'application/json' } }))
        if (!coldSearch) return respond()
        // 从首个模拟请求到首行进入 DOM。保留五个平台各自的响应解析和去重逻辑。
        const delays = { 'search.kuwo.cn': 25, 'songsearch.kugou.com': 40, 'jadeite.migu.cn': 65, 'u.y.qq.com': 95, 'interface.music.163.com': 420 }
        if (!(host in delays)) return respond()
        if (!window.searchSample) {
          const start = performance.now()
          window.searchSample = { sources: {} }
          const observer = new MutationObserver(() => {
            const row = document.querySelector('#view .list-item')
            if (!row?.offsetHeight || !row.innerText.includes('白日梦醒')) return
            window.searchSample.firstRowMs = performance.now() - start
            observer.disconnect()
          })
          observer.observe(document.body, { subtree: true, childList: true, characterData: true })
        }
        setTimeout(() => {
          window.searchSample.sources[host] = delays[host]
          respond()
        }, delays[host])
      })
      return req
    }
  }

  const coldSearch = pass === 'cold-search'
  const songsTest = (pass === 'songs' || coldSearch) && require('./search-results.cjs').setup(dir)
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, fn) => handle(name, async(event, data) => {
    if (songsTest) {
      const response = songsTest.handle(name, data, event.sender)
      if (response !== undefined) return response
    }
    if (pass === 'browse' && name === 'winMain_download_list_get') {
      return Array.from({ length: 40 }, (_, i) => ({
        id: 'download_' + i, status: 'pause', statusText: '已暂停', progress: 15,
        metadata: { quality: '128k', musicInfo: { name: '下载歌曲 ' + i, singer: '歌手' } },
      }))
    }
    if (name === 'winMain_get_data') {
      if (data === 'viewPrevState' && pass === 'playlist-restart') {
        return { url: '/search', query: { text: '分页恢复', type: 'songlist', source: 'all', page: '2' } }
      }
      if (data === 'viewPrevState' && ['browse', 'popover'].includes(pass)) return null
      if (data === 'leaderboardSetting' && ['browse', 'popover'].includes(pass)) return { source: 'kg', boardId: 'kg__8888' }
      if (data === 'searchHistoryList' && pass === 'browse') return ['林俊杰']
      if (data === 'searchHistoryList' && pass === 'popover') {
        return ['许嵩', '侠客行', '方大同', '晴天', '七里香', '富士山下', '葡萄成熟时', '周杰伦', '西海岸', '青花瓷', '一条很长的搜索历史，用于验证截断的文字可以在悬停时完整阅读']
      }
    }
    const result = await fn(event, data)
    if (name === 'common_get_app_setting') {
      await event.sender.executeJavaScript('(' + fixtures.toString() + ')(' + coldSearch + ')')
      if (pass === 'first' || pass === 'browse') {
        assert.equal(result['search.isShowHistorySearch'], pass === 'first')
        assert.equal(result['search.isShowHotSearch'], pass === 'first')
        assert.equal(result['search.isFocusSearchBox'], pass === 'browse')
      }
      Object.assign(result, {
        'common.isAgreePact': pass !== 'first',
        'common.langId': 'zh-cn',
        'download.enable': pass === 'browse',
        'search.isShowHistorySearch': ['first', 'browse', 'popover'].includes(pass),
        'search.isShowHotSearch': ['first', 'browse', 'popover'].includes(pass),
      })
      if (songsTest) {
        await event.sender.executeJavaScript('window.songResponse = ' + songsTest.response.toString() + '; true')
        Object.assign(result, songsTest.settings)
      }
    }
    return result
  })
  const saved = []
  ipcMain.on('winMain_save_data', (_, { path, data }) => {
    if (path === 'viewPrevState') saved.push(data)
  })
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (name, fn) => name === 'winMain_update_check' ? ipcMain : on(name, fn)
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }))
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
        console.log('PASS', pass)
        app.exit(0)
      }).catch(async error => {
        console.error(error, uncaught, await wc.executeJavaScript('[location.hash, document.body.innerText.slice(0, 200), window.requests]'))
        await capture(wc, 'failure')
        app.exit(1)
      })
    })
  })
  async function capture(wc, name) {
    if (!process.env.LX_SEARCH_SHOTS) return
    await delay(300)
    const image = await wc.capturePage()
    fs.writeFileSync(path.join(process.env.LX_SEARCH_SHOTS, name + '.png'), image.resize({ width: songsTest ? wc.getOwnerBrowserWindow().getContentSize()[0] : 1080 }).toPNG())
  }
  async function run(wc) {
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const js = code => wc.executeJavaScript(code, true).catch(error => {
      throw new Error('Renderer script: ' + code, { cause: error })
    })
    const wait = async code => {
      for (let i = 0; i < 100; i++) {
        if (await js('!!(' + code + ')')) return
        await delay(50)
      }
      throw new Error('Timeout: ' + code)
    }
    const hover = async expr => {
      // 等待过渡中的加载层退出，再用真实指针命中控件。
      await wait(`(() => {
        const target = ${expr}
        if (!target || target.closest('[data-lx-modal] .animated')) return false
        const rect = target.getBoundingClientRect()
        const x = Math.round(rect.x + rect.width / 2)
        const y = Math.round(rect.y + rect.height / 2)
        window.point = { x, y }
        return target.contains(document.elementFromPoint(x, y))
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
    const key = (keyCode, modifiers = []) => {
      wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    await wait('document.querySelector("#toolbar input") && location.hash.length > 3')
    await js(`
      window.input = document.querySelector('#toolbar input')
      window.nav = path => [...document.querySelectorAll('#left a')].find(a => { const h = a.getAttribute('href'); return h === '#' + path || h?.startsWith('#' + path + '?') })
      window.option = text => [...document.querySelectorAll('#search-options [role=option]')].find(li => li.innerText.includes(text))
      window.previousOption = () => document.querySelector('#search-option-previous-0')
      window.clearHistory = () => document.querySelector('#search-options button[aria-label="清空搜索历史"]')
      window.confirmClear = () => document.querySelector('#search-options [role=group][aria-label="清空搜索历史？"] button:first-of-type')
      window.optionsCount = () => document.querySelectorAll('#search-options [role=option]').length
      window.backButton = () => document.querySelector('#toolbar [role=group] > button:first-child')
      window.forwardButton = () => document.querySelector('#toolbar [role=group] > button:nth-child(2)')
      window.refreshButton = () => document.querySelector('#toolbar [role=group] > button:nth-child(3)')
      window.pickSource = id => {
        const source = document.querySelector('#view select')
        source.value = id
        source.dispatchEvent(new Event('change'))
      }
      window.query = () => new URLSearchParams(location.hash.split('?')[1])
      window.songs = () => document.querySelector('#view .list')?.parentElement
      window.text = () => document.querySelector('#view').innerText
      window.queryHeading = () => document.querySelector('#view h1')
      window.queryKeyword = () => queryHeading()?.querySelector('bdi')
      window.headingText = () => queryKeyword()?.textContent
      window.visibleTip = () => document.querySelector('body > [role=presentation]')?.textContent.trim() || ''
      window.submit = text => {
        input.focus()
        input.value = text
        input.dispatchEvent(new Event('input', {bubbles:true}))
        input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))
      }
      true
    `)
    assert.equal(await js('!!nav("/search")'), false)
    if (coldSearch) {
      await wait('window.searchSample?.firstRowMs && Object.keys(searchSample.sources).length === 5')
      await wait('document.querySelector("[data-source-index]")?.textContent.trim() === "4 源"')
      console.log(JSON.stringify(await js('window.searchSample')))
      return
    }
    if (songsTest) return songsTest.run({ win: BrowserWindow.fromWebContents(wc), wc, js, wait, click, key, hover, capture })
    if (pass === 'first') {
      await wait('document.body.innerText.includes("许可协议") && query().get("boardId") === "kw__16"')
      assert.equal(await js('document.activeElement === input || requests.includes("hotword.kuwo.cn")'), false)
      assert.equal(await js('requests.includes("wbd.kuwo.cn")'), false)
      await js('lxData.appSetting["common.isAgreePact"] = true')
      await wait('requests.includes("wbd.kuwo.cn") && text().includes("加载失败")')
      // 保存与默认值相反的设置，重启时先检查旧值，再注入浏览场景。
      await js('lxData.updateSetting({"search.isShowHistorySearch": false, "search.isShowHotSearch": false, "search.isFocusSearchBox": true})')
      await wait('!lxData.appSetting["search.isShowHistorySearch"] && !lxData.appSetting["search.isShowHotSearch"] && lxData.appSetting["search.isFocusSearchBox"]')
      return
    }
    if (pass === 'restart') {
      await wait('document.querySelector("#my-list") && query().get("id") === "default"')
      assert.equal(await js('requests.includes("wbd.kuwo.cn")'), false)
      await js('submit("许嵩")')
      await wait('document.querySelector("#view [role=tab][aria-label=歌曲]")')
      await click('document.querySelector("#view [role=tab][aria-label=歌曲]")')
      await wait('text().includes("许嵩的歌")')
      await js('pickSource("kw")')
      await wait('query().get("source") === "kw"')
      await delay(1300)
      return
    }
    if (pass === 'playlist-restart') {
      await wait('query().get("page") === "2" && text().includes("测试歌单 p2") && !refreshButton().disabled')
      assert.equal(await js('query().get("source")'), 'all')
      assert.equal(await js('backButton().disabled && forwardButton().disabled'), true)
      await capture(wc, 'playlist-restart')
      return
    }
    if (pass === 'results') {
      await wait('text().includes("许嵩的歌") && input.value === "许嵩" && query().get("source") === "all" && query().get("page") === "1"')
      assert.equal(await js('headingText()'), '许嵩')
      assert.equal(await js('requests.includes("wbd.kuwo.cn")'), false)
      const win = BrowserWindow.fromWebContents(wc)
      win.setResizable(true)
      win.setContentSize(828, 540)
      const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
      await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); i18n.setLanguage("en-us"); true')
      await wait('text().includes("Song") && innerWidth <= 828')
      assert.ok(await js('queryHeading()?.textContent.trim().startsWith("Search")'))
      assert.ok(await js('document.querySelector("#view").scrollWidth <= document.querySelector("#view").clientWidth'))
      await capture(wc, 'search-dark')
      await js('i18n.setLanguage("zh-cn"); true')
      assert.equal(await js('backButton().disabled'), true)
      assert.equal(await js('forwardButton().disabled'), true)
      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单歌曲")')
      await click('document.querySelector("#toolbar button[aria-label=搜索]")')
      await wait('previousOption() && location.hash.startsWith("#/leaderboard")')
      assert.equal(await js("optionsCount()"), 1)
      await js('lxData.appSetting["odc.isAutoClearSearchList"] = true; lxData.appSetting["odc.isAutoClearSearchInput"] = true')
      await click("previousOption()")
      await wait('text().includes("许嵩的歌")')
      await click('backButton()')
      await wait('location.hash.startsWith("#/leaderboard")')
      await click('input')
      await wait('document.activeElement === input && input.value === "" && !previousOption()')
      return
    }
    if (pass === 'popover') {
      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单歌曲")')
      await js(`
        window.failHot = true
        window.hotWords = ['葡萄成熟时', '我不难过', '学不会', '难过', '平凡之路', '青花瓷']
        window.chips = () => [...document.querySelectorAll('#search-history [role=option]')]
        window.fold = () => document.querySelector('button[aria-controls=search-history]')
        window.hot = () => [...document.querySelectorAll('[id^=search-option-hot-]')]
        window.noOverflow = () => {
          const el = document.querySelector('#search-options')
          return el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().bottom < innerHeight
        }
        true
      `)
      await click('input')
      await wait('requests.includes("hotword.kuwo.cn") && fold() && option("许嵩") && !hot().length')
      await js('window.failHot = false; true')
      key('Escape')
      await wait('!fold()')
      await click('input')
      await wait('fold() && hot().length === 5')
      assert.equal(await js('hot()[0].lastElementChild.innerText'), '葡萄成熟时')
      const visible = await js('chips().length')
      assert.equal(await js('new Set(chips().map(el => el.getBoundingClientRect().top)).size'), 2)
      assert.ok(await js('noOverflow()'))
      const { nodes } = await wc.debugger.sendCommand('Accessibility.getFullAXTree')
      const listbox = nodes.find(node => node.role.value === 'listbox' && node.name.value === '搜索')
      const groups = nodes.filter(node => listbox.childIds.includes(node.nodeId))
      assert.deepEqual(groups.map(node => node.name.value), ['搜索历史', '热门搜索'])
      assert.deepEqual(groups.map(node => node.childIds.length), [visible, 5])
      await capture(wc, 'popover')
      // 折叠的历史不进入键盘选择顺序，异步加载的热搜紧接可见历史。
      for (let i = 0; i < visible + 1; i++) key('Down')
      await wait('input.getAttribute("aria-activedescendant") === hot()[0].id && hot()[0].ariaSelected === "true"')
      await click('fold()')
      await wait('chips().length === 11 && fold().ariaExpanded === "true"')
      assert.ok(await js('noOverflow() && chips().at(-1).firstChild.scrollWidth > chips().at(-1).firstChild.clientWidth'))
      await capture(wc, 'popover-expanded')
      const hoverChip = async expr => {
        const point = await js(`(() => {
          const rect = ${expr}.getBoundingClientRect()
          return { x: Math.round(rect.left + 20), y: Math.round(rect.top + rect.height / 2) }
        })()`)
        wc.sendInputEvent({ type: 'mouseMove', ...point })
      }
      await hoverChip('chips().at(-1)')
      await wait('document.querySelector("body > [role=presentation]")?.textContent.trim() === chips().at(-1).innerText')
      await click('fold()')
      await wait('fold().ariaExpanded === "false"')
      assert.equal(await js('chips().length'), visible)
      await hoverChip('option("许嵩")')
      await wait('getComputedStyle(option("许嵩").nextElementSibling).opacity === "1"')
      await capture(wc, 'popover-hover')
      const beforeDelete = await js('location.hash')
      await click('option("许嵩").nextElementSibling')
      await wait('!option("许嵩") && document.activeElement === input')
      assert.equal(await js('location.hash'), beforeDelete)
      await click('option("侠客行")')
      await wait('query().get("text") === "侠客行" && query().get("source") === "all"')
      await click('backButton()')
      await wait('location.hash.startsWith("#/leaderboard")')
      await click('input')
      await wait('previousOption() && fold() && hot().length === 5')
      assert.equal(await js('chips().some(el => el.innerText === "侠客行")'), false)
      await capture(wc, 'popover-previous')
      const win = BrowserWindow.fromWebContents(wc)
      win.setResizable(true)
      win.setContentSize(828, 540)
      const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
      await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); i18n.setLanguage("en-us"); true')
      await wait('innerWidth <= 828 && fold()?.innerText.includes("Show all") && noOverflow()')
      await capture(wc, 'popover-narrow-dark')
      await js('i18n.setLanguage("zh-cn"); true')
      await click('clearHistory()')
      await wait('confirmClear() && chips().length > 0')
      await capture(wc, 'popover-confirm')
      await click('confirmClear()')
      await wait('!chips().length && previousOption() && !clearHistory() && hot().length === 5')
      await click('hot()[0]')
      await wait('location.hash.startsWith("#/search") && query().get("source") === "all"')
      await click('backButton()')
      await wait('location.hash.startsWith("#/leaderboard")')
      await click('input')
      await wait('previousOption() && clearHistory() && !chips().length')
      await click('clearHistory()')
      await click('confirmClear()')
      await wait('previousOption() && !clearHistory()')
      // 清空保留的输入时分组不变，不能留下之前的高亮导致空回车意外导航。
      key('Down')
      await wait('previousOption().ariaSelected === "true"')
      key('Tab')
      await wait('document.activeElement.getAttribute("aria-label") === "清空搜索框"')
      key('Enter')
      await wait('document.activeElement === input && !input.value && !input.hasAttribute("aria-activedescendant")')
      key('Enter')
      await delay(100)
      assert.equal(await js('location.hash'), beforeDelete)
      return
    }
    if (pass === 'interactions') {
      await wait('location.hash.length > 3 && document.querySelector("#toolbar input")')
      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard") && text().includes("榜单歌曲")')
      await js('lxData.appSetting["search.isShowHistorySearch"] = true; true')

      // 提交会写历史；同一搜索条目换条件保留草稿，失焦显示已提交关键词。
      await js('submit("周杰伦")')
      await wait('query().get("text") === "周杰伦" && query().get("type") === "music"')
      await js('submit("林俊杰")')
      await wait('query().get("text") === "林俊杰" && headingText() === "林俊杰"')
      await js(`(() => {
        input.focus()
        input.value = '周杰伦'
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await wait('input.value === "周杰伦"')
      assert.equal(await js('query().get("text")'), '林俊杰')
      assert.equal(await js('headingText()'), '林俊杰')
      await click('document.querySelector("#view [role=tab][aria-label=歌单]")')
      await wait('query().get("type") === "songlist" && query().get("text") === "林俊杰"')
      await wait('text().includes("测试歌单")')
      assert.equal(await js('input.value'), '林俊杰')
      assert.equal(await js('headingText()'), '林俊杰')
      await click('input')
      await wait('document.activeElement === input && input.value === "周杰伦"')
      key('Enter')
      await wait('query().get("text") === "周杰伦" && query().get("type") === "songlist" && query().get("page") === "1" && headingText() === "周杰伦"')

      // 搜索页清空：清掉输入与结果，保留来源和类型、页码回到 1，展示候选分组。
      await click('document.querySelector("#toolbar button[aria-label=清空搜索框]")')
      await wait('location.hash.startsWith("#/search") && !query().get("text") && query().get("type") === "songlist" && query().get("page") === "1" && document.activeElement === input && input.value === "" && !queryHeading()')
      await wait('option("林俊杰") && option("周杰伦")')
      await capture(wc, 'search-cleared')

      // 空白提交不导航。
      const blankHash = await js('location.hash')
      key('Enter')
      await delay(150)
      assert.equal(await js('location.hash'), blankHash)
      assert.equal(await js('document.activeElement === input'), true)

      // 结果标签：左右键只移动焦点，Enter 确认切换。
      await js('document.querySelector("#view [role=tab][aria-selected=true]").focus()')
      await wait('document.activeElement?.getAttribute("role") === "tab"')
      key('Left')
      await wait('document.activeElement?.getAttribute("aria-label") === "歌曲"')
      assert.equal(await js('query().get("type")'), 'songlist')
      key('Enter')
      await wait('query().get("type") === "music"')

      // 历史管理：右键移除单条，Tab 到清空按钮并清空，焦点回到输入框。
      await click('input')
      await wait('option("林俊杰") && option("许嵩")')
      await js('option("林俊杰").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))')
      await wait('!option("林俊杰")')
      assert.equal(await js('!!option("许嵩")'), true)
      await wait('document.activeElement === input')
      key('Tab')
      await wait('document.activeElement?.getAttribute("aria-label") === "搜索"')
      key('Tab')
      await wait('clearHistory() && document.activeElement === clearHistory()')
      key('Tab', ['shift'])
      await wait('document.activeElement?.getAttribute("aria-label") === "搜索"')
      key('Tab')
      await wait('clearHistory() && document.activeElement === clearHistory()')
      key('Enter')
      await wait('confirmClear() && document.activeElement.innerText === "取消"')
      key('Escape')
      await wait('document.activeElement === input && clearHistory() && option("许嵩")')
      await click('clearHistory()')
      await wait('confirmClear() && option("许嵩")')
      key('Tab', ['shift'])
      await wait('confirmClear() && document.activeElement === confirmClear()')
      key('Enter')
      await wait('document.activeElement === input && !option("许嵩")')
      await capture(wc, 'search-cleared-history')

      // 离开搜索页后，「上次搜索」保留完整条件并可恢复；展示保留文本并全选。
      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard")')
      await click('input')
      await wait('document.activeElement === input && previousOption() && input.value === ""')
      await click("previousOption()")
      await wait('query().get("text") === "周杰伦" && query().get("type") === "songlist" && text().includes("测试歌单")')
      await click('nav("/leaderboard")')
      await wait('location.hash.startsWith("#/leaderboard") && document.querySelector("#toolbar input").value === ""')
      await click('input')
      await wait('document.activeElement === input && input.value === "周杰伦"')
      await wait('input.selectionStart === 0 && input.selectionEnd === 3')
      key('Escape')
      await delay(120)
      assert.equal(await js('document.activeElement === input && input.value === "周杰伦" && !document.querySelector("#search-options")'), true)
      await wc.insertText('草稿')
      await wait('input.value === "草稿"')
      await js('input.blur()')
      await wait('input.value === ""')
      await click('input')
      await wait('document.activeElement === input && input.value === "草稿"')
      await click('nav("/setting")')
      await wait('location.hash.startsWith("#/setting") && input.value === ""')
      await click('input')
      await wait('document.activeElement === input && input.value === "周杰伦"')
      key('Enter')
      await wait('location.hash.startsWith("#/search") && query().get("text") === "周杰伦" && query().get("type") === "songlist" && query().get("source") === "all"')

      // 搜索标题跟随已提交关键词。长文本保持单行，截断时悬停查看全文。
      const win = BrowserWindow.fromWebContents(wc)
      win.setResizable(true)
      win.setContentSize(828, 540)
      await wait('innerWidth <= 828')
      await click('document.querySelector("#view [role=tab][aria-label=歌曲]")')
      await wait('text().includes("周杰伦的歌") && headingText() === "周杰伦"')
      await js('pickSource("kw")')
      await wait('query().get("source") === "kw" && text().includes("周杰伦的歌") && headingText() === "周杰伦"')
      const shortHeight = await js('queryHeading().clientHeight')
      assert.equal(shortHeight, 32)
      const tabsTop = await js('document.querySelector("#view [role=tablist]").getBoundingClientRect().top')
      await hover('queryKeyword()')
      await delay(650)
      assert.equal(await js('visibleTip()'), '')
      const longText = '想找一首很久以前听过的歌，记得歌手和旋律，也记得歌词里写到深夜的街道、初夏的雨和一次匆匆的告别，却始终想不起具体的歌名。'
      await js(`submit(${JSON.stringify(longText)})`)
      await wait(`headingText() === ${JSON.stringify(longText)} && text().includes(${JSON.stringify(longText + '的歌')})`)
      await js('input.blur()')
      assert.equal(await js('queryHeading().clientHeight'), shortHeight)
      assert.equal(await js('document.querySelector("#view [role=tablist]").getBoundingClientRect().top'), tabsTop)
      assert.ok(await js('queryHeading().scrollWidth <= queryHeading().clientWidth && queryHeading().scrollHeight <= queryHeading().clientHeight'))
      assert.ok(await js('queryKeyword().scrollWidth > queryKeyword().clientWidth && getComputedStyle(queryKeyword()).textOverflow === "ellipsis"'))
      await hover('queryHeading().querySelector("span")')
      await wait('!visibleTip()')
      await capture(wc, 'search-query-long')
      await hover('queryKeyword()')
      await wait(`visibleTip() === ${JSON.stringify(longText)}`)
      await capture(wc, 'search-query-tooltip')
      await hover('queryHeading().querySelector("span")')
      await wait('!visibleTip()')

      const narrowWidth = await js('queryKeyword().clientWidth')
      win.setContentSize(1114, 718)
      await wait('queryKeyword().clientWidth > ' + narrowWidth)
      const wideHeight = await js('queryHeading().clientHeight')
      assert.equal(wideHeight, 36)
      await capture(wc, 'search-query-wide')

      const extraLongText = 'VeryLongSongTitleWithoutSpaces'.repeat(24)
      await js(`submit(${JSON.stringify(extraLongText)})`)
      await wait(`headingText() === ${JSON.stringify(extraLongText)}`)
      assert.equal(await js('queryHeading().clientHeight'), wideHeight)
      assert.ok(await js('queryHeading().scrollWidth <= queryHeading().clientWidth && queryKeyword().scrollWidth > queryKeyword().clientWidth'))
      await js('submit("新关键词")')
      await wait('headingText() === "新关键词" && text().includes("新关键词的歌") && queryKeyword().scrollWidth <= queryKeyword().clientWidth')
      return
    }
    await wait('nav("/leaderboard").ariaSelected === "true" && text().includes("榜单歌曲")')
    assert.equal(await js('document.activeElement === input'), true, '手动开启自动聚焦后重启生效')
    await js('lxData.updateSetting({"search.isFocusSearchBox": false})')
    await wait('!lxData.appSetting["search.isFocusSearchBox"]')
    await js('songs().scrollTop = 500; document.querySelector("#view ul.scroll").scrollTop = 80')
    await click('input')
    await wait('option("林俊杰") && option("热门歌曲")')
    key('Escape')
    await wait('!option("林俊杰")')
    await wc.insertText('许')
    await wait('option("许嵩")')
    key('Down')
    await wait('option("许嵩").ariaSelected === "true"')
    key('Enter')
    await wait('text().includes("许嵩的歌") && query().get("source") === "all"')
    assert.equal(await js('input.value'), '许嵩')
    await capture(wc, 'search')
    await js('pickSource("kw")')
    await wait('query().get("source") === "kw"')
    await js('submit("许巍")')
    await wait('text().includes("许巍的歌") && query().get("source") === "kw"')
    await js('[...document.querySelectorAll("#view button")].find(b => b.innerText === "2").click()')
    await wait('query().get("page") === "2"')
    await click('backButton()')
    await wait('songs()?.scrollTop === 500 && input.value === "" && document.querySelector("#view ul.scroll").scrollTop === 80')
    await capture(wc, 'board')
    await click('input')
    await wait("previousOption()")
    await capture(wc, 'shortcuts')
    await click("previousOption()")
    await wait('query().get("source") === "kw" && query().get("page") === "2" && text().includes("许巍的歌")')
    await click('document.querySelector("#view [role=tab][aria-label=歌单]")')
    await wait('text().includes("测试歌单")')
    await click('document.querySelector("#view h4")')
    await wait('location.hash.startsWith("#/songList/detail") && text().includes("测试详情")')
    await delay(1200)
    assert.equal(saved.at(-1).url, '/search')
    assert.equal(saved.at(-1).query.type, 'songlist')
    await js('submit("新搜索")')
    await wait('query().get("text") === "新搜索"')
    await click('backButton()')
    await wait('location.hash.startsWith("#/songList/detail") && text().includes("测试详情")')
    await click('backButton()')
    await wait('query().get("source") === "kw" && input.value === "许巍" && text().includes("测试歌单")')
    await click('backButton()')
    await wait('songs()?.scrollTop === 500')
    await click('nav("/setting")')
    await click('document.querySelector("#view [role=tab][aria-label=搜索设置]")')
    await wait('document.querySelector("#view #search")')
    await js('submit("测试")')
    await wait('location.hash.startsWith("#/search")')
    await click('backButton()')
    await wait('document.querySelector("#view #search")')
    await click('nav("/download")')
    await click('document.querySelector("#view [role=tab][aria-label=已暂停]")')
    await wait('text().includes("下载歌曲")')
    await js('songs().scrollTop = 320; submit("测试")')
    await wait('location.hash.startsWith("#/search")')
    await click('backButton()')
    await wait('document.querySelector("#view [aria-label=已暂停][aria-selected=true]") && songs()?.scrollTop === 320')
    await click('nav("/list")')
    await wait('document.querySelector("#my-list") && input.value === ""')
    await delay(1300)
  }
  require('../dist/main.js')
}

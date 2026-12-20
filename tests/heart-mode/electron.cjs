// 仅在一次性目录内执行生产构建。用本地响应驱动真实 IPC、播放器和界面。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-heart-'))
  try {
    for (const pass of ['start', 'restart']) {
      const run = require('node:child_process').spawnSync(require('electron'), [
        '--user-data-dir=' + dir, '--mute-audio', __filename, pass,
      ], { timeout: 90000, env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_HEART_DIR: dir }, stdio: 'inherit' })
      if (run.status !== 0) throw new Error('Electron ' + pass + ' failed: ' + (run.error?.message ?? run.status))
    }
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
} else {
  const dir = process.env.LX_HEART_DIR
  assert.ok(dir && path.basename(dir).startsWith('lx-heart-') && dir === process.env.HOME)
  const { app, ipcMain, globalShortcut, safeStorage, BrowserWindow } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  globalShortcut.register = () => false
  const restart = process.argv.includes('restart')
  const credentialPath = path.join(dir, 'netease.session')
  // 重启时模拟本地已有会话，始终与系统钥匙串隔离。
  safeStorage.isAsyncEncryptionAvailable = async() => restart && fs.existsSync(credentialPath)
  if (restart) {
    fs.writeFileSync(credentialPath, 'test-only')
    safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret'
    safeStorage.decryptStringAsync = async() => ({ result: JSON.stringify({ MUSIC_U: 'sample' }), shouldReEncrypt: false })
  }
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  let batch = 0
  let fail = restart ? 'liked' : ''
  let scans = 0
  let uid = 8
  let nickname = 'LX Test'
  const avatar = 'https://p1.music.126.net/test/avatar.jpg'
  const avatarImage = fs.readFileSync(path.join(__dirname, '../../src/renderer/assets/images/defaultUser.jpg'))
  let batchSize = 30
  const recommendationSeeds = []
  const delayedBatches = []
  const song = id => ({
    id,
    dt: 45000,
    name: id === 1 ? '初夏 · 演示' : '测试歌曲 ' + id,
    ar: [{ name: 'LX Test' }],
    al: { name: 'Album', picUrl: 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=' },
    privilege: { id, maxbr: 128000 },
  })
  const api = (route, data, headers) => {
    const origin = route.startsWith('/weapi') ? 'https://music.163.com' : 'https://interface.music.163.com'
    mock.get(origin).intercept({ path: route, method: 'POST' }).reply(() => ({
      statusCode: 200, data: JSON.stringify({ code: 200, ...data() }), responseOptions: { headers },
    })).persist()
  }
  api('/eapi/login/qrcode/unikey', () => ({ unikey: 'test-only' }))
  api('/eapi/login/qrcode/client/login', () => ({ code: ++scans === 1 ? 802 : 803 }), { 'set-cookie': ['MUSIC_U=sample; Path=/'] })
  const likedSong = () => song(uid === 8 ? 1 : 2)
  api('/weapi/nuser/account/get', () => ({ profile: { nickname, userId: uid, avatarUrl: avatar } }))
  api('/weapi/user/playlist', () => ({ playlist: fail === 'liked' ? [] : [{ specialType: 5, creator: { userId: uid }, id: uid + 10 }] }))
  api('/eapi/v6/playlist/detail', () => ({ playlist: { trackIds: [{ id: likedSong().id }] } }))
  api('/weapi/v3/song/detail', () => ({ songs: [likedSong()], privileges: [likedSong().privilege] }))
  api('/eapi/playmode/intelligence/list', () => {
    if (fail === 'switch') {
      fail = ''
      uid++
      return { code: 301 }
    }
    if (fail === 'login') return { code: 301 }
    const offset = 100 * ++batch
    return { data: Array.from({ length: batchSize }, (_, i) => ({ id: offset + i, recommended: i % 2 === 0, songInfo: song(offset + i) })) }
  })
  const wav = Buffer.alloc(44 + 8000 * 2 * 45)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24)
  wav.writeUInt32LE(16000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.sin(i * 0.1) * 100, i)
  const file = path.join(dir, '试听 #1 100%.wav')
  fs.writeFileSync(file, wav)
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, callback) => handle(name, async(event, data) => {
    if (name === 'winMain_download_list_get') {
      return [{
        id: 'download_74',
        isComplate: true,
        status: 'completed',
        statusText: 'OK',
        progress: 100,
        metadata: {
          filePath: file,
          fileName: path.basename(file),
          quality: '128k',
          ext: 'wav',
          musicInfo: {
            id: 'wy_74',
            source: 'wy',
            name: 'Download test',
            singer: 'LX Test',
            interval: '00:45',
            meta: { songId: 74, picUrl: song(74).al.picUrl, albumName: 'Album', qualitys: [], _qualitys: {} },
          },
        },
      }]
    }
    if (name === 'winMain_get_music_url') return fail === 'source' ? '' : pathToFileURL(file).href
    if (name === 'winMain_get_palyer_lyric') return { lyric: '[00:00.00]Test', tlyric: '', rlyric: '', lxlyric: '' }
    if (name === 'winMain_get_data' && data === 'viewPrevState') return { url: '/list', query: { id: 'default' } }
    if (name === 'winMain_netease' && fail === 'offline' && data.op === 'recommend') {
      return { account: { nickname: 'LX Test', ready: true, persistent: false, revision: 1 }, error: 'network' }
    }
    let result = await callback(event, data)
    if (name === 'winMain_netease' && result.account.avatarUrl && fail !== 'avatar') {
      assert.equal(result.account.avatarUrl, avatar + '?param=64y64')
      // 保持外网请求全部禁用，只替换本次 IPC 返回的缩略图。
      result = { ...result, account: { ...result.account, avatarUrl: 'data:image/jpeg;base64,' + avatarImage.toString('base64') } }
    }
    if (name === 'winMain_netease' && data.op === 'recommend') {
      recommendationSeeds.push(data.id)
      await delayedBatches.shift()?.promise
    }
    if (name === 'common_get_app_setting') {
      if (restart && !event.sender.isDestroyed()) {
        await event.sender.executeJavaScript(`if (!window.mediaCommands) {
          window.mediaCommands = {}
          const media = navigator.mediaSession
          const register = media.setActionHandler.bind(media)
          media.setActionHandler = (key, fn) => {
            window.mediaCommands[key] = fn
            register(key, fn)
          }
        }; true`)
      }
      Object.assign(result, {
        'common.isAgreePact': true,
        'common.langId': 'zh-cn',
        'common.randomAnimate': false,
        'player.autoSkipOnError': true,
        'common.playBarProgressStyle': 'full',
        'download.enable': true,
        'player.waitPlayEndStop': false,
        'player.togglePlayMethod': 'listLoop',
        'list.addMusicLocationType': 'bottom',
      })
    }
    if (name === 'winMain_netease') console.log('mock', data.op, result.error || result.code || 'ok')
    return result
  })
  const on = ipcMain.on.bind(ipcMain)
  ipcMain.on = (name, fn) => name === 'winMain_update_check' ? ipcMain : on(name, fn)
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => done({ cancel: true }))
    wc.on('did-finish-load', () => {
      if (!wc.getURL().includes('/index.html')) return
      run(wc).then(() => { console.log('PASS Electron', restart ? 'restart' : 'start'); app.exit(0) }).catch(async err => {
        console.error(err)
        await capture(wc, 'failure')
        app.exit(1)
      })
    })
  })
  async function capture(wc, name) {
    if (process.env.LX_HEART_SHOTS && !await wc.executeJavaScript('!!document.querySelector("[role=dialog] img")')) {
      await wc.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      fs.writeFileSync(path.join(process.env.LX_HEART_SHOTS, name + '.png'), (await wc.capturePage()).toPNG())
    }
  }
  async function run(wc) {
    wc.setBackgroundThrottling(false)
    const { updateFile } = await import('music-metadata/node')
    const cover = fs.readFileSync(path.join(__dirname, '../../src/common/theme/images/china_ink.jpg'))
    assert.ok(cover.length > 400_000)
    await updateFile(file, { picture: [{ format: 'image/jpeg', data: cover, type: 'Cover (front)' }] })
    const js = code => wc.executeJavaScript(code, true).catch(err => { throw new Error(code.slice(0, 100) + ' – ' + err.message) })
    const keyboard = keyCode => {
      wc.sendInputEvent({ type: 'keyDown', keyCode })
      if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' })
      wc.sendInputEvent({ type: 'keyUp', keyCode })
    }
    const clickAt = (x, y) => {
      wc.sendInputEvent({ type: 'mouseMove', x, y })
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    }
    const wait = async(code, timeout = 7000) => {
      const end = Date.now() + timeout
      do {
        if (typeof code === 'function' ? code() : await js('!!(' + code + ')')) return
        await delay(100)
      } while (Date.now() < end)
      throw new Error('Timeout: ' + code)
    }
    await wait('document.querySelector("#my-list")')
    await delay(650)
    await js(`
      window.findText = text => [...document.querySelectorAll('button,li')].find(el => el.textContent.trim() === text && el.offsetWidth && !el.closest('[aria-hidden=true]'))
      window.mode = () => document.querySelector('#player button[aria-expanded]')
      window.detailMode = () => document.querySelector('#container > :not(#right) button[aria-expanded]')
      window.accountButton = () => document.querySelector('#toolbar button[aria-expanded], #toolbar button[aria-haspopup=dialog]')
      window.accountPanel = () => document.querySelector('#netease-account')
      window.loginClose = () => document.querySelector('[role=dialog] header button[aria-label="关闭"]')
      window.songId = () => lxData.playMusicInfo.musicInfo?.id
      window.fire = (el,key) => el.dispatchEvent(new KeyboardEvent('keydown', {key,bubbles:true,cancelable:true}))
      window.clickKey = key => document.querySelector('#player [aria-label="'+i18n.t(key)+'"]').click()
      window.rightClick = el => el.dispatchEvent(new MouseEvent("contextmenu",{clientX:155,clientY:145,bubbles:true}))
      window.defaultSongs = () => require('electron').ipcRenderer.invoke('player_list_music_get','default').then(list => list.map(song => song.id))
      window.out = []
      app_event.on('playerPlaying', n => out.push(n))
      true
    `)
    await wait('mode()')
    wc.sendInputEvent({ type: 'mouseMove', x: 20, y: 30 })
    const open = async label => {
      await js('mode().focus(); fire(mode(), "Enter")')
      await wait('findText("' + label + '")')
      console.log('UI', label)
      await js('findText("' + label + '").click()')
    }
    const playDownload = async heart => {
      await js('location.hash="#/download"')
      await wait('[...document.querySelectorAll("#view .list-item")].some(el => el.innerText.includes("Download test"))')
      await js('rightClick([...document.querySelectorAll("#view .list-item")].find(el=>el.innerText.includes("Download test")))')
      const label = heart ? '以此歌曲开启心动模式' : '播放'
      await wait('findText("' + label + '")')
      await js('findText("' + label + '").click()')
      await wait('songId()==="download_74" && navigator.mediaSession.playbackState === "playing"')
      assert.equal(await js('lxData.playMusicInfo.playSource'), heart ? 'heart' : 'list')
      // 不能让歌曲自带的在线缩略图掩盖本地大封面加载失败。
      await wait(`lxData.musicInfo.pic?.startsWith("file:") &&
        [...document.querySelectorAll("#player img")].some(img => img.currentSrc === lxData.musicInfo.pic && img.naturalWidth > 0) &&
        navigator.mediaSession.metadata?.artwork.some(img => img.src === lxData.musicInfo.pic)`)
      assert.ok(fs.readFileSync(new URL(await js('lxData.musicInfo.pic'))).equals(cover))
      console.log('PASS downloaded cover', heart ? 'heart' : 'list')
    }
    if (restart) {
      await wait('accountButton()?.textContent.trim() === "LX Test"')
      await js('accountButton().click()')
      await wait('accountPanel()?.innerText.includes(i18n.t("heart_unready")) && findText("重新获取")')
      assert.equal(scans, 0)
      fail = ''
      await js('findText("重新获取").click()')
      await wait('accountPanel()?.innerText.includes(i18n.t("heart_ready")) && !findText("重新获取")')
      assert.ok(!await js('accountPanel().innerText.includes(i18n.t("heart_memory"))'))
      await capture(wc, 'account-restored')
      await js('findText("退出登录").click()')
      await wait('!accountPanel() && accountButton().textContent.trim() === "登录网易云"')
      assert.ok(!fs.existsSync(credentialPath))
      console.log('PASS toolbar restore, refresh and sign out')
      assert.equal(await js('mode().getAttribute("aria-label").includes("心动")'), false)
      assert.equal(await js('lxData.playMusicInfo.playSource'), 'list')
      assert.equal(batch, 0)
      assert.deepEqual(await js('defaultSongs()'), ['wy_100', 'wy_101'])
      await checkRecovery({ js, wait, open })
      await js('findText("关闭").click()')
      await wait('!document.querySelector("[role=dialog]")')
      // 活跃会话中重新指定种子，换号后只用新账号重试一次。
      const before = recommendationSeeds.length
      fail = 'switch'
      await js('rightClick(document.querySelectorAll("#my-list .list-item")[1])')
      await wait('findText("以此歌曲开启心动模式")')
      await js('findText("以此歌曲开启心动模式").click()')
      await wait('songId() === "wy_101" && mode().ariaLabel.includes("剩余") && navigator.mediaSession.playbackState === "playing"', 12000)
      assert.deepEqual(recommendationSeeds.slice(before), ['101', '101'])
      await playDownload(false)
      await wait(() => global.lx.player_status.status === 'playing')
      await js('mediaCommands.stop({ action: "stop" })')
      await wait('navigator.mediaSession.playbackState === "none"')
      await wait(() => global.lx.player_status.status === 'stoped')
      assert.equal(await js('songId()'), 'download_74')
      await js('mediaCommands.play({ action: "play" })')
      await wait('navigator.mediaSession.playbackState === "playing"')
      await wait(() => global.lx.player_status.status === 'playing')
      console.log('PASS active account switch, system stop and resume')
      return
    }
    await wait('accountButton()?.textContent.trim() === "登录网易云"')
    await capture(wc, 'signed-out')
    await js('accountButton().focus()')
    keyboard('Enter')
    await wait('document.querySelector("[role=dialog] img") && document.activeElement === loginClose()')
    keyboard('Escape')
    await wait('document.activeElement === accountButton() && !document.querySelector("[role=dialog]")')
    assert.equal(await js('songId()'), undefined)
    await open('心动模式')
    await wait('document.querySelector("[role=dialog] img") && document.activeElement === loginClose()')
    await js('loginClose().click()')
    await delay(600)
    assert.equal(await js('songId()'), undefined)
    await wait('document.activeElement === mode() && !document.querySelector("[role=dialog]")', 2200)
    await open('心动模式')
    await wait('out.length && songId() === "wy_1"', 10000)
    await wait('!document.querySelector("[role=dialog]")')
    await wait('accountButton().querySelector("img")?.naturalWidth > 0 && accountButton().textContent.trim() === "LX Test"')
    await js('accountButton().focus()')
    keyboard('Space')
    await wait('accountButton().ariaExpanded === "true" && accountPanel()?.innerText.includes("心动模式已就绪")')
    assert.equal(await js('navigator.mediaSession.playbackState'), 'playing')
    keyboard('Tab')
    await wait('document.activeElement === findText("退出登录")')
    keyboard('Escape')
    await wait('document.activeElement === accountButton() && !accountPanel()')
    // 后台测试窗口接收 Tab 但不产生 focusin。只为隔离窗口模拟前台焦点。
    wc.debugger.attach()
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await js('accountButton().click()')
    await wait('accountPanel()')
    keyboard('Tab')
    await wait('document.activeElement === findText("退出登录")')
    keyboard('Tab')
    await wait('!accountPanel()')
    wc.debugger.detach()
    console.log('PASS toolbar login, avatar, keyboard and focus')
    await open('查看心动队列')
    await wait('findText("换一批") && document.activeElement === findText("关闭")')
    await delay(180)
    await capture(wc, 'queue')
    keyboard('Tab')
    await delay(100)
    assert.ok(await js('document.activeElement === findText("换一批")'))
    for (const [index, id] of [100, 101].entries()) {
      await js(`document.querySelector('[role=dialog] button[aria-label="歌曲操作 · 测试歌曲 ${id}"]').click()`)
      await wait('findText("添加到...")')
      await js('findText("添加到...").click()')
      const button = 'document.querySelector("[data-lx-modal] button[aria-label*=试听列表]")'
      await wait(button + '?.offsetWidth && !' + button + '.closest("[data-lx-modal]").querySelector(".animated")')
      await js(button + '.click()')
      await wait('document.querySelectorAll("#my-list .list-item").length === ' + (index + 1))
      await wait('document.querySelectorAll("[data-lx-modal]").length === 1')
    }
    assert.deepEqual(await js('defaultSongs()'), ['wy_100', 'wy_101'])
    assert.equal(await js('songId()'), 'wy_1')
    await js('fire(document.activeElement, "Escape")')
    await delay(500)
    await wait('document.activeElement === mode() && !document.querySelector("[role=dialog]")', 2200)
    await js('clickKey("player__next"); clickKey("player__next"); clickKey("player__next")')
    await wait('songId() === "wy_102" && out.length === 2')
    await js('clickKey("player__prev")')
    await wait('songId() === "wy_1" && out.length === 3')
    await open('查看心动队列')
    await wait('findText("换一批")')
    await delay(600)
    await js('document.querySelectorAll("[role=dialog] .virtualized-list button")[4].dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))')
    await wait('songId() === "wy_104" && out.length === 4')
    await js('findText("换一批").click()')
    await wait('document.querySelector("[role=dialog]").innerText.includes("测试歌曲 200")')
    fail = 'offline'
    await js('findText("换一批").click()')
    await wait('document.querySelector("[role=dialog]").innerText.includes("网络异常")')
    assert.ok(await js('document.querySelector("[role=dialog]").innerText.includes("测试歌曲 200")'))
    fail = 'login'
    await js('findText("换一批").click()')
    await wait('findText("扫码登录")')
    fail = ''
    await js('findText("扫码登录").click()')
    await wait('document.querySelector("[role=dialog]").innerText.includes("测试歌曲 300")')
    await js('findText("关闭").click()')
    await wait('!document.querySelector("[role=dialog]")')
    // 让系统分配独占回环端口，仅对本次创建的服务发请求。
    const http = require('node:http')
    const listen = http.Server.prototype.listen
    let local
    http.Server.prototype.listen = function(port, host, ...args) {
      if (port === 0 && host === '127.0.0.1') local = this
      return listen.call(this, port, host, ...args)
    }
    const openAPI = enabled => js('require("electron").ipcRenderer.invoke("winMain_open_api_action",{action:"enable",data:{enable:' + enabled + ',port:"0",bindLan:false}})')
    try {
      assert.ok((await openAPI(true)).status)
    } finally {
      http.Server.prototype.listen = listen
    }
    assert.equal(local.address().address, '127.0.0.1')
    const control = route => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: local.address().port, path: route }, res => {
        let body = ''
        res.on('data', part => { body += part })
        res.on('end', () => res.statusCode === 200 ? resolve(body) : reject(new Error('HTTP ' + res.statusCode)))
      }).on('error', reject)
    })
    assert.equal(JSON.parse(await control('/status')).name, '测试歌曲 104')
    assert.match(await control('/lyric'), /Test/)
    await control('/pause')
    await wait('navigator.mediaSession.playbackState === "paused"')
    await control('/play')
    await wait('navigator.mediaSession.playbackState === "playing"')
    await control('/collect')
    await openAPI(false)
    console.log('PASS loopback Open API')
    await delay(500)
    assert.equal(await js('songId()'), 'wy_104')
    await js('clickKey("player__pic_tip")')
    await wait('detailMode()')
    await delay(700)
    await js('fire(detailMode(), "Enter")')
    await wait('findText("查看心动队列")')
    await delay(300)
    await capture(wc, 'detail')
    await js('fire(document.activeElement, "Escape"); [...document.querySelectorAll("button")].find(b => b.ariaLabel===i18n.t("player__hide_detail_tip")).click()')
    await wait('!detailMode()')
    await wait('!document.querySelector("[role=dialog]")')
    const win = BrowserWindow.fromWebContents(wc)
    win.setResizable(true)
    win.setContentSize(740, 510)
    const themes = require('../../src/common/theme/index.json')
    for (const [style, lang, id] of [['middle', 'en-us', 'black'], ['mini', 'zh-tw', 'green'], ['full', 'ko-kr', 'green']]) {
      const theme = themes.find(t => t.id === id).config
      const colors = { ...theme.themeColors, ...theme.extInfo }
      if (style === 'mini') colors['--color-primary'] = '#75469b'
      await js('setTheme(' + JSON.stringify(colors) + '); lxData.appSetting["common.playBarProgressStyle"]="' + style + '"; i18n.setLanguage("' + lang + '")')
      await js('lxData.appSetting["common.controlBtnPosition"]="' + (style === 'middle' ? 'right' : 'left') + '"')
      await delay(420)
      const [x, y] = await js('(() => { const r = accountButton().getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)] })()')
      clickAt(x, y)
      await wait('accountPanel()?.innerText.includes(i18n.t("heart_ready"))')
      assert.ok(await js('accountPanel().getBoundingClientRect().left >= 0 && accountPanel().getBoundingClientRect().right <= innerWidth && accountPanel().scrollWidth <= accountPanel().clientWidth'))
      if (style === 'middle') {
        assert.ok(await js(`accountButton().getBoundingClientRect().right < document.querySelector('#toolbar button[aria-label="' + i18n.t("min") + '"]').getBoundingClientRect().left`))
        await capture(wc, 'account-right')
      }
      clickAt(330, 300)
      await wait('!accountPanel()')
      await js('mode().focus(); fire(mode(),"Enter")')
      await wait('findText(i18n.t("heart_queue"))')
      await delay(250)
      assert.ok(await js('findText(i18n.t("heart_queue")).getBoundingClientRect().right <= innerWidth'))
      await capture(wc, 'menu-' + style)
      await js('findText(i18n.t("heart_queue")).click()')
      await wait('document.querySelector("[role=dialog] .virtualized-list button+button") && document.activeElement === findText(i18n.t("btn_close"))')
      await js('document.querySelector("[role=dialog] .virtualized-list button+button").click()')
      await delay(200)
      assert.ok(await js('document.querySelector("[role=dialog]").scrollWidth <= document.querySelector("[role=dialog]").clientWidth'))
      await capture(wc, 'queue-' + style)
      await js('findText(i18n.t("btn_close")).click()')
      await wait('!document.querySelector("[role=dialog]")')
    }
    await js('i18n.setLanguage("zh-cn")')
    await delay(220)
    await open('退出心动模式')
    await js('clickKey("player__next")')
    await wait('!songId() && !navigator.mediaSession.metadata && navigator.mediaSession.playbackState === "none"')
    await js('rightClick(document.querySelectorAll(".default-list")[1])')
    await wait('findText("心动播放")')
    await js('findText("心动播放").click()')
    await wait('songId()==="wy_104" && out.length>=5')
    await js('document.querySelectorAll(".default-list")[1].click()')
    await wait('document.querySelector("#my-list .list-item")')
    await js('rightClick(document.querySelector("#my-list .list-item"))')
    await wait('findText("以此歌曲开启心动模式")')
    const count = await js('out.length')
    await js('clickKey("player__pause"); findText("以此歌曲开启心动模式").click()')
    await delay(500)
    assert.equal(await js('out.length'), count)
    await js('clickKey("player__play")')
    await wait('out.length > ' + count)
    console.log('PASS themes, keyboard, favorites and local menus')
    // 在本机回环地址提供原 SDK 的模拟歌单响应，不访问在线歌单。
    const item = song(73)
    item.name = 'The longest title · 演示音乐与虚拟队列 '.repeat(5)
    const server = require('node:http').createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ code: 200, playlist: { name: 'LX Test', creator: { nickname: 'Test' }, tracks: [item], trackIds: [{ id: 73 }] }, privileges: [item.privilege] }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    await js(`
      const http = require('node:http')
      const request = http.request
      http.request = (opt, cb) => request({ hostname:'127.0.0.1', port:${server.address().port}, path:'/', method:'POST' }, cb)
      location.hash = '#/songList/detail?source=wy&id=17'
    `)
    await wait('findText("心动播放")')
    await delay(450)
    await capture(wc, 'playlist')
    await js('findText("心动播放").click()')
    await wait('songId()==="wy_73" && navigator.mediaSession.playbackState === "playing"')
    await open('查看心动队列')
    await delay(600)
    await capture(wc, 'long')
    await js('findText("关闭").click()')
    await delay(450)
    server.close()
    console.log('PASS online playlist')
    await playDownload(true)
    await open('退出心动模式')
    const played = await js('out.length')
    await open('心动模式')
    await wait('mode().ariaLabel.includes("心动模式") && mode().ariaLabel.includes("剩余")')
    assert.equal(await js('out.length'), played)
    assert.ok(await js('lxData.musicInfo.pic && lxData.musicInfo.lrc.includes("Test")'))
    console.log('PASS downloaded song')
    await js('location.hash="#/setting"')
    await wait('findText("定时暂停")')
    await js('findText("定时暂停").click()')
    await wait('document.querySelector("input[type=number]") && findText("确认")')
    await delay(450)
    await js(`
      const timeInput = document.querySelector('input[type=number]')
      timeInput.value = '1'
      timeInput.dispatchEvent(new Event('input',{bubbles:true}))
      const later = window.setTimeout
      window.setTimeout = (fn, ms, ...args) => later(fn, ms === 60000 ? 100 : ms, ...args)
      findText('确认').click()
      window.setTimeout = later
      true
    `)
    await wait('lx.isPlayedStop && navigator.mediaSession.playbackState==="paused"')
    await js('clickKey("player__play")')
    await wait('!lx.isPlayedStop')
    fail = 'source'
    await js('clickKey("player__next")')
    await wait('lxData.status.value === i18n.t("heart_source")', 21000)
    const failed = await js('songId()')
    await delay(5200)
    assert.equal(await js('songId()'), failed)
    fail = ''
    await js('clickKey("player__next")')
    await wait('navigator.mediaSession.playbackState==="playing"')
    console.log('PASS scheduled stop and error circuit breaker')
    await js('location.hash="#/list?id=default"')
    await wait('document.querySelector("#my-list")')
    await js('location.hash="#/setting?name=SettingPlay"')
    await wait('document.querySelector("#view #play")')
    await delay(450)
    assert.ok(!await js('document.querySelector("#view").innerText.includes("网易云音乐") || findText("退出登录")'))
    await js('accountButton().click()')
    await wait('findText("退出登录") && accountPanel().innerText.includes(i18n.t("heart_memory"))')
    await capture(wc, 'account')
    // 内存会话没有凭据文件，在隔离目录内用同名空目录模拟删除失败。
    fs.mkdirSync(credentialPath)
    try {
      await js('findText("退出登录").click()')
      await wait('findText("重试清除") && !mode().ariaLabel.includes("心动模式")')
      await capture(wc, 'logout-error')
    } finally {
      fs.rmdirSync(credentialPath)
    }
    await js('findText("重试清除").click()')
    await wait('!accountPanel() && accountButton().textContent.trim() === "登录网易云"')
    nickname = '超长昵称示例'.repeat(6)
    fail = 'avatar'
    await js('accountButton().click()')
    await wait('accountButton().ariaExpanded === "false" && !document.querySelector("[role=dialog]")')
    await wait('!accountButton().querySelector("img") && accountButton().querySelector("svg")')
    fail = ''
    assert.ok(await js('accountButton().querySelector("bdi").scrollWidth > accountButton().querySelector("bdi").clientWidth'))
    await js('accountButton().click()')
    await wait('findText("退出登录")')
    assert.equal(await js('accountPanel().querySelector("bdi").textContent'), nickname)
    await capture(wc, 'account-long')
    await js('accountButton().click()')
    assert.ok(!await js('mode().ariaLabel.includes("心动模式")'))
    await open('心动模式')
    await wait('mode().ariaLabel.includes("剩余")')
    console.log('PASS sign out, standalone login and start before restart')
  }
  async function checkRecovery({ js, wait, open }) {
    fail = 'switch'
    await open('心动模式')
    await wait('songId() === "wy_2" && out.length && !document.querySelector("[role=dialog]")', 15000)
    assert.deepEqual(recommendationSeeds, ['1', '2'])
    await open('退出心动模式')
    await js('clickKey("player__next")')
    await wait('!songId() && !navigator.mediaSession.metadata')

    // 从真实列表启动，等音频自然结束后再取消补充或替换请求。
    await js('rightClick(document.querySelector("#my-list .list-item"))')
    await wait('findText("播放")')
    await js('findText("播放").click()')
    await wait('songId() === "wy_100" && navigator.mediaSession.playbackState === "playing"')
    await js('window.endedSongs = []; app_event.on("playerEnded", () => endedSongs.push(songId())); true')
    for (const replace of [false, true]) {
      batchSize = 1
      await open('心动模式')
      await wait('mode().ariaLabel.includes("剩余 1 首")')
      const lastSong = 'wy_' + batch * 100
      batchSize = 30
      const old = Promise.withResolvers()
      delayedBatches.push(old)
      await js('clickKey("player__next")')
      await wait(() => !delayedBatches.length)
      await wait('songId() === "' + lastSong + '" && navigator.mediaSession.playbackState === "playing"')
      await open('查看心动队列')
      await wait('document.querySelector("[role=dialog]")?.innerText.includes("正在补充推荐")')
      await js('app_event.setProgress(44)')
      await wait('endedSongs.includes("' + lastSong + '")')
      if (replace) {
        const fresh = Promise.withResolvers()
        delayedBatches.push(fresh)
        await js('findText("换一批").click()')
        await wait(() => !delayedBatches.length)
        old.resolve()
        // 旧响应先返回时，等待中的切歌必须继续等待换批结果。
        await delay(200)
        assert.equal(await js('songId()'), lastSong)
        assert.ok(await js('mode().ariaLabel.includes("心动模式")'))
        fresh.resolve()
        await wait('songId() === "wy_' + batch * 100 + '" && navigator.mediaSession.playbackState === "playing"')
        assert.ok(await js('mode().ariaLabel.includes("剩余 29 首")'))
      } else {
        await js('findText("退出心动模式").click()')
        old.resolve()
        await wait('songId() === "wy_101" && navigator.mediaSession.playbackState === "playing"')
        assert.equal(await js('lxData.playMusicInfo.playSource'), 'list')
      }
    }
    console.log('PASS account switch, exit and replace after end')
  }
  require('../../dist/main.js')
}

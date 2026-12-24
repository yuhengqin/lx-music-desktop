// 仅在一次性目录内执行生产构建。用本地响应驱动真实 IPC、播放器和界面。
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-heart-'))
  try {
    const profiles = new Map()
    for (const pass of ['recent-start', 'recent-restart', 'recent-resume', 'progress', 'match', 'likes', 'cache-start', 'cache-offline', 'resume-start', 'resume-paused', 'resume-auto', 'resume-list', 'resume-other', 'queue', 'queue-restart', 'start', 'restart']) {
      const group = pass === 'restart' ? 'start' : pass.split('-')[0]
      if (!profiles.has(group)) profiles.set(group, fs.mkdtempSync(path.join(root, 'lx-heart-')))
      const dir = profiles.get(group)
      const run = require('node:child_process').spawnSync(require('electron'), [
        '--user-data-dir=' + dir, '--mute-audio', __filename, pass,
      ], { timeout: 90000, env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_HEART_DIR: dir }, stdio: 'inherit' })
      if (run.status !== 0) throw new Error('Electron ' + pass + ' failed: ' + (run.error?.message ?? run.status))
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true })
  }
} else {
  const dir = process.env.LX_HEART_DIR
  assert.ok(dir && path.basename(dir).startsWith('lx-heart-') && dir === process.env.HOME)
  const { app, ipcMain, globalShortcut, safeStorage, BrowserWindow } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  // 测试只通过 webContents 驱动，不让多次重启的窗口抢占桌面键盘输入。
  app.on('browser-window-created', (_, win) => { win.show = () => {} })
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  globalShortcut.register = () => false
  const restart = process.argv.includes('restart')
  const resume = process.argv.at(-1).startsWith('resume-') ? process.argv.at(-1) : ''
  const checking = resume === 'resume-paused' ? Promise.withResolvers() : null
  const credentialPath = path.join(dir, 'netease.session')
  const cacheTest = process.argv.at(-1).startsWith('cache-')
  // 重启时模拟本地已有会话，始终与系统钥匙串隔离。
  safeStorage.isAsyncEncryptionAvailable = async() => !!(restart || resume || cacheTest) && fs.existsSync(credentialPath)
  if (restart || resume || cacheTest) {
    if (!process.argv.includes('cache-offline')) fs.writeFileSync(credentialPath, JSON.stringify({ MUSIC_U: 'sample' }))
    safeStorage.getSelectedStorageBackend = () => 'gnome_libsecret'
    safeStorage.encryptStringAsync = async text => Buffer.from(text)
    safeStorage.decryptStringAsync = async bytes => ({ result: bytes.toString(), shouldReEncrypt: false })
  }
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  let batch = 0
  let fail = restart ? 'liked' : process.argv.includes('cache-offline') ? 'offline' : ''
  let scans = 0
  let uid = resume === 'resume-other' ? 9 : 8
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
  api('/weapi/nuser/account/get', () => {
    if (cacheTest && fail === 'offline') throw new Error('offline')
    return { profile: { nickname, userId: uid, avatarUrl: avatar } }
  })
  api('/weapi/user/playlist', () => ({ playlist: fail === 'liked' ? [] : [{ specialType: 5, creator: { userId: uid }, id: uid + 10 }] }))
  let likes
  const writes = []
  api('/eapi/v6/playlist/detail', () => {
    if (fail === 'readLikes') return { code: 500 }
    const tracks = likes ? likes.map(song) : [likedSong()]
    return { playlist: { id: uid + 10, specialType: 5, creator: { userId: uid }, trackIds: tracks.map(({ id }) => ({ id })), tracks } }
  })
  api('/eapi/playlist/manipulate/tracks', () => {
    if (fail === 'writeLike') return { code: 500 }
    const { id, like } = writes.at(-1)
    likes = like ? [Number(id), ...likes] : likes.filter(value => String(value) !== id)
    return { code: 200 }
  })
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
    if (name === 'winMain_get_music_url_cache') {
      if (fail === 'source') return null
      const now = Date.now()
      return {
        ...data,
        url: pathToFileURL(file).href,
        requestSeq: 1,
        resolvedAt: now,
        lastUsedAt: now,
        expiresAt: null,
      }
    }
    if (name === 'winMain_get_palyer_lyric') return { lyric: '[00:00.00]Test', tlyric: '', rlyric: '', lxlyric: '' }
    if (name === 'winMain_get_data' && data === 'viewPrevState') return { url: '/list', query: { id: 'default' } }
    if (name === 'winMain_netease' && fail === 'offline' && data.op === 'recommend') {
      return { account: { nickname: 'LX Test', ready: true, persistent: false, revision: 1 }, error: 'network' }
    }
    if (name === 'winMain_netease' && data.op === 'setLike') writes.push(data)
    let result = await callback(event, data)
    if (checking && name === 'winMain_netease' && data.op === 'status') await checking.promise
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
        'player.isSavePlayTime': !!resume || process.argv.includes('queue'),
        'player.startupAutoPlay': resume === 'resume-auto' || process.argv.includes('queue-restart'),
        'list.addMusicLocationType': 'bottom',
        'list.actionButtonsVisible': process.argv.includes('likes'),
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
      run(wc).then(async() => {
        // 测试脚本用 app.exit(0) 跳过系统托盘/退出流程，这里显式等待一次真实的退出前落盘确认，
        // 避免异步合并写入（500ms）尚未落盘就被强退导致下一个重启阶段读到旧进度。
        await new Promise(resolve => {
          const token = 999999
          const timer = setTimeout(() => {
            ipcMain.removeListener('winMain_before_quit_flush_done', done)
            resolve()
          }, 1500)
          const done = (event, reply) => {
            if (event.sender === wc && reply?.token === token) {
              clearTimeout(timer)
              ipcMain.removeListener('winMain_before_quit_flush_done', done)
              resolve()
            }
          }
          if (wc.isDestroyed()) return resolve()
          ipcMain.on('winMain_before_quit_flush_done', done)
          wc.send('winMain_before_quit_flush', token)
        })
        console.log('PASS Electron', process.argv.at(-1))
        app.exit(0)
      }).catch(async err => {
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
        if (typeof code === 'function' ? await code() : await js('!!(' + code + ')')) return
        await delay(100)
      } while (Date.now() < end)
      throw new Error('Timeout: ' + code)
    }
    await wait('document.querySelector("#my-list")')
    await delay(650)
    await js(`
      window.findText = text => [...document.querySelectorAll('button,li')].find(el => el.textContent.trim() === text && el.offsetWidth && !el.closest('[aria-hidden=true]'))
      window.queue = () => document.querySelector('#play-queue')
      window.queueButton = () => document.querySelector('#player [data-queue-trigger]')
      window.queueClose = () => queue()?.querySelector('header [aria-label="' + i18n.t('btn_close') + '"]')
      window.row = i => queue()?.querySelector('[data-index="' + i + '"]')
      window.rowSong = i => row(i)?.querySelector('button[aria-pressed]')
      window.rowPlay = i => row(i)?.querySelector('button[aria-label="' + i18n.t('player__play') + '"]')
      window.visibleTip = () => document.querySelector('#play-queue [role=tooltip], body > [role=presentation]')?.textContent.trim() || ''
      window.mode = () => document.querySelector('#player button[aria-expanded]:not([data-queue-trigger])')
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
    const openQueue = async() => {
      await js('queueButton().focus()')
      keyboard('Enter')
      await wait('queue() && document.activeElement === queueClose()')
    }
    const playDownload = async heart => {
      await js('location.hash="#/download"')
      await wait('[...document.querySelectorAll("#view .list-item")].some(el => el.innerText.includes("Download test"))')
      await js('rightClick([...document.querySelectorAll("#view .list-item")].find(el=>el.innerText.includes("Download test")))')
      const label = heart ? '以此歌曲开启心动模式' : '播放'
      await wait('findText("' + label + '")')
      assert.ok(await js('findText("收藏")'))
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
    const hover = async selector => {
      // 虚拟列表在滚动期间仍会渲染歌曲，但会暂时禁用指针命中。
      await wait(`getComputedStyle(${selector}).pointerEvents !== 'none'`)
      const point = await js(`(() => {
        const r = (${selector}).getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      // 与拖放测试一样，通过 Chromium 在后台窗口按坐标命中真实控件。
      wc.debugger.attach()
      try {
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      } finally {
        wc.debugger.detach()
      }
      await wait(`(${selector}).matches(':hover')`)
      return point
    }
    if (process.argv.at(-1).startsWith('recent-')) {
      return require('../recent-plays.electron.cjs')({ wc, js, wait, keyboard, playDownload, hover, capture, pass: process.argv.at(-1) })
    }
    if (process.argv.includes('progress')) return require('../play-progress.cjs')({ wc, js, wait, keyboard, playDownload, hover, capture })
    if (process.argv.includes('match')) return checkMatch({ wc, js, wait, open, openQueue, hover, keyboard })
    if (process.argv.includes('likes') || cacheTest) {
      likes = [1]
      if (process.argv.includes('cache-offline')) {
        // 一个目标只来自红心详情，另一个只来自上次公开搜索。重启后均可离线只读展示。
        await wait('document.querySelectorAll("#my-list .list-item [data-netease-like]").length === 2')
        assert.deepEqual(await js(`[...document.querySelectorAll('#my-list .list-item [data-netease-like]')]
          .map(el => [el.ariaPressed, el.ariaDisabled])`), [['true', 'true'], ['false', 'true']])
      }
      await js(`
        window.likedView = () => document.querySelector('#my-list section[aria-label="网易云红心"]')
        window.likesBtn = () => document.querySelector('#player [data-netease-like]')
        window.cloudRows = () => [...likedView().querySelectorAll('.list-item')]
        window.loveSongs = () => require('electron').ipcRenderer.invoke('player_list_music_get', 'love')
        document.querySelector('#my-list button[aria-label="网易云红心"]').focus()
      `)
      keyboard('Enter')
      if (cacheTest) {
        await wait('cloudRows().length === 1 && cloudRows()[0].querySelector("[data-netease-like]")?.ariaPressed === "true"')
        assert.ok(fs.existsSync(credentialPath + '.likes'))
        if (process.argv.includes('cache-start')) {
          await js(`
            const { Writable, Readable } = require('node:stream')
            window.matchRequests = 0
            require('node:http').request = (opts, callback) => {
              const req = new Writable({ write: (_, __, done) => done() })
              req.on('finish', () => {
                matchRequests++
                const data = { code: 200, result: { songs: [${JSON.stringify(song(73))}] } }
                callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), { statusCode: 200, headers: {} }))
              })
              return req
            }
            require('electron').ipcRenderer.invoke('player_list_music_add', {
              id: 'default', addMusicLocationType: 'bottom',
              musicInfos: ['初夏 · 演示', '测试歌曲 73'].map((name, index) => ({
                id: 'kw_' + (index + 8), source: 'kw', name, singer: 'LX Test', interval: '00:45',
                meta: { songId: index + 8, albumName: 'Album', qualitys: [], _qualitys: {} }
              }))
            })
          `)
          await js('location.hash = "#/list?id=default"')
          await wait('!likedView() && document.querySelectorAll("#my-list .list-item [data-netease-like][aria-pressed]").length === 2')
          assert.equal(await js('matchRequests'), 1)
          assert.equal(writes.length, 0)
          wc.session.flushStorageData()
          return
        }
        await wait('likedView().innerText.includes(i18n.t("likes_cached"))')
        await js('window.dispatchEvent(new Event("offline")); cloudRows()[0].querySelector("[data-netease-like]").focus()')
        keyboard('Space')
        assert.equal(await js('document.activeElement.ariaDisabled'), 'true')
        await hover('cloudRows()[0].querySelector("[data-netease-like]")')
        await wait('cloudRows()[0].querySelector("[role=tooltip]")?.textContent === i18n.t("likes_cached")')
        await capture(wc, 'offline-likes')
        fail = ''
        likes = [3, 5]
        await js('window.dispatchEvent(new Event("online"))')
        await wait('cloudRows().length === 2 && cloudRows()[0].innerText.includes("测试歌曲 3") && !likedView().innerText.includes(i18n.t("likes_cached"))')
        assert.equal(await js('cloudRows()[0].querySelector("[data-netease-like]").ariaDisabled'), 'false')
        assert.equal(writes.length, 0)
        await capture(wc, 'reconnected-likes')
        await js('accountButton().click()')
        await wait('findText("退出登录")')
        await js('findText("退出登录").click()')
        await wait('!cloudRows().length && likedView().innerText.includes("登录网易云音乐")')
        assert.equal(fs.existsSync(credentialPath + '.likes'), false)
        return
      }
      await wait('likedView()?.innerText.includes("登录网易云音乐")')
      await js('likedView().querySelector("header button").click()')
      await wait('cloudRows().length === 1 && !document.querySelector("[role=dialog]")', 11000)
      assert.deepEqual(await js('[...likedView().querySelectorAll("header button")].map(b => [b.innerText.trim(), b.querySelector("use")?.href.baseVal])'),
        [['播放全部', '#icon-play'], ['心动播放', '#icon-heart-mode']])
      assert.equal(await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").disabled'), false)
      assert.equal(await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").getAttribute("aria-label")'), await js('i18n.t("refresh")'))
      await require('../song-table.cjs')({ js, wait, key: keyboard, capture, wc }, 'likes')
      await js('findText("心动播放").click()')
      await wait('likesBtn()?.ariaPressed === "true" && songId() === "wy_1" && out.length')
      assert.ok(await js(`(() => {
        const centerY = el => {
          const rect = el.getBoundingClientRect()
          return rect.top + rect.height / 2
        }
        const cover = document.querySelector('#player button[aria-label="' + i18n.t('player__pic_tip') + '"]')
        return [likesBtn(), document.querySelector('#player button[aria-label=收藏]')]
          .every(button => Math.abs(centerY(button) - centerY(cover)) < 1)
      })()`), '红心和收藏应与封面垂直居中')
      await hover('mode()')
      await wait('mode().ariaExpanded === "true" && findText("退出心动模式")')
      await delay(550)
      assert.equal(await js('visibleTip()'), '')
      assert.ok(await js(`(() => {
        const exit = findText("退出心动模式")
        const r = exit.getBoundingClientRect()
        return mode().ariaLabel.includes("剩余") && exit.parentElement.innerText.includes(mode().ariaLabel) &&
          exit.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })()`))
      await hover('queueButton()')
      await delay(550)
      assert.equal(await js('queueButton().ariaLabel'), '心动列表')
      assert.equal(await js('visibleTip()'), '')
      for (const [name, selector] of [
        ['player', 'document.querySelector("#player button[aria-label=收藏]")'],
        ['song', 'cloudRows()[0].querySelector("button[aria-label=加入歌单]")'],
      ]) {
        assert.equal(await js(selector + '.querySelector("use").getAttribute("xlink:href")'), '#icon-collect')
        await hover(selector)
        await delay(550)
        assert.equal(await js('visibleTip()'), '', name)
        await js(selector + '.click()')
        await wait('document.querySelector("[data-lx-modal] h2")?.textContent.startsWith("收藏") && document.querySelector(\'[data-lx-modal] button[aria-label="把该歌曲收藏到「我的收藏」"]\')')
        await wait('!document.querySelector("[data-lx-modal] .animated")')
        assert.equal(await js('document.querySelector("[data-lx-modal] button[aria-label=新建列表] use").getAttribute("xlink:href")'), '#icon-addTo')
        await capture(wc, name + '-collect')
        await js('document.querySelector("[data-lx-modal] header button").click()')
        await wait('!document.querySelector("[data-lx-modal]")')
      }
      const point = await hover('cloudRows()[0].querySelector("[data-netease-like]")')
      clickAt(point.x, point.y)
      await wait('likesBtn().ariaPressed === "false" && likedView().innerText.includes("还没有红心歌曲")')
      assert.deepEqual(likes, [])
      await js('likesBtn().focus()')
      keyboard('Space')
      await wait('likesBtn().ariaPressed === "true" && cloudRows().length === 1')
      assert.equal(await js('navigator.mediaSession.playbackState'), 'playing')
      await openQueue()
      await wait('rowSong(1) && !queue().classList.contains("animated")')
      const queueHeart = 'row(1).querySelector("[data-netease-like]")'
      await hover('rowSong(1)')
      await js('window.dispatchEvent(new Event("offline"))')
      await hover(queueHeart)
      await wait('visibleTip() === i18n.t("likes_cached")')
      keyboard('Escape')
      await wait('queue() && !visibleTip()')
      await hover('rowSong(1)')
      await js('window.dispatchEvent(new Event("online"))')
      await wait(queueHeart + '.ariaLabel === i18n.t("likes_add")')
      await hover(queueHeart)
      await delay(950)
      assert.equal(await js('visibleTip()'), '')
      await js(queueHeart + '.click()')
      await wait('cloudRows().length === 2 && row(1).querySelector("[data-netease-like]").ariaPressed === "true"')
      await capture(wc, 'likes-queue')
      await js('queueClose().click()')
      await wait('!queue()')
      assert.deepEqual(likes, [100, 1])
      assert.deepEqual(await js('loveSongs()'), [])
      assert.equal(await js('songId()'), 'wy_1')
      assert.equal(await js('out.length'), 1)
      fail = 'writeLike'
      await js('likesBtn().click(); likesBtn().click()')
      await wait('document.querySelector("[data-lx-modal]")?.innerText.includes(i18n.t("heart_business"))')
      assert.equal(await js('likesBtn().ariaPressed'), 'true')
      assert.equal(writes.length, 4)
      await js('document.querySelector("[data-lx-modal] footer button").click()')
      await wait('!document.querySelector("[data-lx-modal]")')
      fail = 'readLikes'
      await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").click()')
      await wait('likedView().innerText.includes(i18n.t("heart_business")) && cloudRows().length === 2')
      assert.equal(await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").disabled'), false)
      fail = ''
      likes.splice(0, likes.length, ...Array.from({ length: 12 }, (_, i) => i + 3))
      assert.equal(await js('likedView().querySelector("header").innerText.includes(i18n.t("likes_refresh"))'), false)
      await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").click()')
      await wait('likesBtn().ariaPressed === "false" && cloudRows()[0]?.innerText.includes("测试歌曲 3")')
      await hover('cloudRows()[1].querySelector(".name")')
      await wait('cloudRows()[1].querySelector(".num button svg").getBoundingClientRect().width > 0')
      await capture(wc, 'likes')
      BrowserWindow.fromWebContents(wc).setContentSize(740, 510)
      await delay(350)
      await capture(wc, 'likes-small')
      await js('cloudRows()[1].querySelector(".num button").focus()')
      keyboard('Space')
      await wait('songId() === "wy_4" && cloudRows()[1].ariaCurrent === "true"')
      assert.equal(await js('lxData.playMusicInfo.listId'), 'default')
      await js('lxData.appSetting["list.isClickPlayList"] = true; rightClick(cloudRows()[2])')
      await wait('rowMenu()?.querySelector("[aria-label=播放]")')
      await js('rowMenu().querySelector("[aria-label=播放]").click()')
      await wait('songId() === "wy_5" && lxData.playMusicInfo.listId === "temp"')
      await js('cloudRows()[1].click(); cloudRows()[1].click()')
      await wait('songId() === "wy_4" && lxData.playMusicInfo.listId === "temp"')
      assert.deepEqual(await js('defaultSongs()'), ['wy_4'])
      await js('i18n.setLanguage("en-us")')
      await wait('findText("Play all")')
      assert.ok(await js(`[...document.querySelectorAll('#my-list button[aria-current=page], #my-list section header button')]
        .every(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)`))
      await capture(wc, 'likes-small-en')
      await js('i18n.setLanguage("zh-cn")')
      await wait('findText("播放全部")')
      await js('findText("播放全部").click()')
      await wait('songId() === "wy_3" && !mode().ariaLabel.includes("心动模式")')
      // 刷新后同一行已经换歌。扣住列表通知，等 invoke 确实返回后再放行。
      likes.shift()
      await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").click()')
      await wait('cloudRows()[0]?.innerText.includes("测试歌曲 4")')
      const send = wc.send
      let release
      wc.send = function(name, ...args) {
        if (name !== 'player_list_music_overwrite') return send.call(this, name, ...args)
        release = () => send.call(this, name, ...args)
      }
      await js(`(() => {
        const ipc = require('electron').ipcRenderer
        const invoke = ipc.invoke
        ipc.invoke = function(name, ...args) {
          const result = invoke.call(this, name, ...args)
          if (name === 'player_list_music_overwrite') {
            ipc.invoke = invoke
            result.then(() => { window.listWriteReturned = true })
          }
          return result
        }
        cloudRows()[2].querySelector('.num button').click()
      })()`)
      await wait('window.listWriteReturned')
      assert.equal(await js('songId()'), 'wy_3')
      wc.send = send
      release()
      await wait('songId() === "wy_6" && lxData.playMusicInfo.listId === "temp" && navigator.mediaSession.playbackState === "playing"')
      console.log('PASS likes playback after delayed list notification')
      assert.deepEqual(await js('loveSongs()'), [])
      await js('accountButton().click()')
      await wait('findText("退出登录")')
      await js('findText("退出登录").click()')
      await wait('!likesBtn() && !cloudRows().length && likedView().innerText.includes("登录网易云音乐")')
      assert.equal(await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").disabled'), true)
      assert.equal(await js('document.querySelector("#toolbar [role=group] > button:nth-child(3)").getAttribute("aria-label")'), await js('i18n.t("nav__refresh_unavailable")'))
      console.log('PASS NetEase likes, independent local favorites, failed write, refresh, playback and logout')
      return
    }
    if (resume) return checkResume({ wc, js, wait, openQueue, open })
    if (process.argv.includes('queue-restart')) {
      assert.equal((await js('defaultSongs()')).length, 1200)
      assert.equal(await js('require("electron").ipcRenderer.invoke("winMain_get_data","playInfo")'), null)
      await openQueue()
      await wait('findText("发现音乐") && findText("清空")?.disabled')
      assert.ok(await js('!songId() && !out.length && !navigator.mediaSession.metadata'))
      const win = BrowserWindow.fromWebContents(wc)
      win.setResizable(true)
      win.setContentSize(740, 510)
      const theme = require('../../src/common/theme/index.json').find(t => t.id === 'black').config
      await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); i18n.setLanguage("en-us")')
      await wait('findText("Discover music") && findText("Clear")?.disabled')
      await delay(400)
      assert.ok(await js('queue().scrollWidth <= queue().clientWidth && queue().scrollHeight <= queue().clientHeight'))
      await capture(wc, 'playlist-empty-dark')
      console.log('PASS empty playlist after restart with autoplay enabled')
      return
    }
    if (process.argv.includes('queue')) return checkQueue({ wc, js, wait, openQueue, keyboard, clickAt, hover, open, playDownload })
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
      await checkRecovery({ js, wait, open, openQueue })
      await js('queueClose().click()')
      await wait('!queue()')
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
    console.log('PASS toolbar login, avatar, keyboard and focus')
    await openQueue()
    await wait('findText("换一批") && document.activeElement === queueClose()')
    await delay(180)
    await capture(wc, 'queue')
    keyboard('Tab')
    await delay(100)
    await wait('document.activeElement === findText("换一批")')
    wc.debugger.detach()
    await hover('rowSong(1)')
    const more = await hover('row(1).querySelector("[aria-label^=歌曲操作]")')
    clickAt(more.x, more.y)
    await wait('findText("下一首播放")')
    assert.ok(await js('!findText("收藏") && !findText("从播放列表移除")'))
    await capture(wc, 'heart-more')
    keyboard('Escape')
    await wait('document.activeElement === row(1).querySelector("[aria-label^=歌曲操作]")')
    for (const [index, id] of [100, 101].entries()) {
      const target = `document.querySelector('#play-queue button[aria-label="歌曲操作 · 测试歌曲 ${id}"]').closest('[data-index]')`
      if (index === 0) {
        assert.equal(await js(target + '.querySelector("button[aria-label=收藏] use").getAttribute("xlink:href")'), '#icon-collect')
        await js(target + '.querySelector("[aria-label=收藏]").click()')
      } else {
        await js('rightClick(' + target + ')')
        await wait('findText("收藏")')
        await js('findText("收藏").click()')
      }
      const button = 'document.querySelector(\'[data-lx-modal] button[aria-label="把该歌曲收藏到「试听列表」"]\')'
      await wait(button + '?.offsetWidth && !' + button + '.closest("[data-lx-modal]").querySelector(".animated")')
      await js(button + '.click()')
      await wait('document.querySelectorAll("#my-list .list-item").length === ' + (index + 1))
      await wait('document.querySelectorAll("[data-lx-modal]").length === 0 && queue()')
    }
    assert.deepEqual(await js('defaultSongs()'), ['wy_100', 'wy_101'])
    assert.equal(await js('songId()'), 'wy_1')
    keyboard('Escape')
    await wait('document.activeElement === queueButton() && !queue()', 2200)
    await js('clickKey("player__next"); clickKey("player__next"); clickKey("player__next")')
    await wait('songId() === "wy_102" && out.length === 2')
    await js('clickKey("player__prev")')
    await wait('songId() === "wy_1" && out.length === 3')
    await openQueue()
    await wait('findText("换一批")')
    await delay(600)
    await js('rowSong(3).dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))')
    await wait('songId() === "wy_104" && out.length === 4')
    await js('findText("换一批").click()')
    await wait('queue().innerText.includes("测试歌曲 200")')
    fail = 'offline'
    await js('findText("换一批").click()')
    await wait('queue().innerText.includes("网络异常")')
    assert.ok(await js('queue().innerText.includes("测试歌曲 200")'))
    fail = 'login'
    await js('findText("换一批").click()')
    await wait('findText("扫码登录")')
    fail = ''
    await js('findText("扫码登录").click()')
    await wait('queue().innerText.includes("测试歌曲 300")')
    await js('queueClose().click()')
    await wait('!queue()')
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
    assert.equal(await js('document.querySelector("[data-detail-controls] button[aria-label=收藏] use").getAttribute("xlink:href")'), '#icon-collect')
    await js('document.querySelector("[data-detail-controls] button[aria-label=收藏]").click()')
    await wait('document.querySelector("[data-lx-modal] h2")?.textContent.startsWith("收藏") && !document.querySelector("[data-lx-modal] .animated")')
    await capture(wc, 'detail-collect')
    await js('document.querySelector("[data-lx-modal] header button").click()')
    await wait('!document.querySelector("[data-lx-modal]")')
    await js('document.querySelector("[data-detail-controls] [data-queue-trigger]").click()')
    await wait('queue() && row(0)')
    await delay(300)
    await capture(wc, 'detail')
    keyboard('Escape')
    await wait('!queue() && document.activeElement.closest("[data-detail-controls]")')
    await js('[...document.querySelectorAll("button")].find(b => b.ariaLabel===i18n.t("player__hide_detail_tip")).click()')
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
        assert.ok(await js('accountButton().getBoundingClientRect().right < document.querySelector(\'#toolbar button[aria-label="\' + i18n.t("min") + \'"]\').getBoundingClientRect().left'))
        await capture(wc, 'account-right')
      }
      clickAt(330, 300)
      await wait('!accountPanel()')
      await js('mode().focus(); fire(mode(),"Enter")')
      await wait('findText(i18n.t("heart_exit"))')
      assert.equal(await js('queueButton().ariaLabel'), await js('i18n.t("heart_queue")'))
      assert.ok(!await js('findText(i18n.t("heart_queue"))'))
      await capture(wc, 'menu-' + style)
      keyboard('Escape')
      await openQueue()
      await wait('row(1)')
      await delay(220)
      await hover('rowSong(1)')
      assert.ok(await js('queue().scrollWidth <= queue().clientWidth && queue().getBoundingClientRect().bottom < document.querySelector("#player").getBoundingClientRect().top'))
      await capture(wc, 'queue-' + style)
      await js('queueClose().click()')
      await wait('!queue()')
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
      http.request = require('node:https').request = (opt, cb) => request({ hostname:'127.0.0.1', port:${server.address().port}, path:'/', method:'POST' }, cb)
      location.hash = '#/songList/detail?source=wy&id=17'
    `)
    await wait('findText("心动播放")')
    await delay(450)
    await capture(wc, 'playlist')
    await js('findText("心动播放").click()')
    await wait('songId()==="wy_73" && navigator.mediaSession.playbackState === "playing"')
    await openQueue()
    await delay(600)
    await capture(wc, 'long')
    await js('queueClose().click()')
    await wait('!queue()')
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
  async function checkResume({ wc, js, wait, openQueue, open }) {
    if (checking) {
      await openQueue()
      await wait('queue()?.innerText.includes(i18n.t("heart_preparing"))')
      assert.ok(!await js('queue().innerText.includes(i18n.t("queue_empty"))'))
      checking.resolve()
    }
    await wait('accountButton()?.textContent.trim() === "LX Test"')
    const read = key => js('require("electron").ipcRenderer.invoke("winMain_get_data","' + key + '")')
    const pauseAt = async time => {
      await js('clickKey("player__pause")')
      await wait('navigator.mediaSession.playbackState === "paused"')
      await js('app_event.setProgress(' + time + ')')
      await wait(async() => (await read('heartProgress'))?.time === time)
    }
    if (resume === 'resume-start') {
      await open('心动模式')
      await wait('songId() === "wy_1" && navigator.mediaSession.playbackState === "playing"')
      await js('clickKey("player__next")')
      await wait('songId() === "wy_100" && navigator.mediaSession.playbackState === "playing"')
      await openQueue()
      await wait('rowSong(1)?.innerText.includes("测试歌曲 101")')
      await js('row(1).querySelector("[aria-label=从播放列表移除]").click()')
      await wait('rowSong(1)?.innerText.includes("测试歌曲 102")')
      await pauseAt(17)
      assert.equal((await read('heartQueue')).queue.length, 28)
      assert.ok(!await read('playInfo'))
      return
    }
    if (resume === 'resume-other') {
      // 昵称相同但账号不同，只恢复普通列表。
      await wait('songId() === "wy_72" && lxData.playMusicInfo.playSource === "list"')
      assert.ok(!await read('heartQueue'))
      assert.ok(!await read('heartProgress'))
      assert.equal(batch, 0)
      return
    }
    if (resume === 'resume-list') {
      await wait('songId() === "wy_100" && lxData.playMusicInfo.playSource === "heart"')
      assert.equal(batch, 0)
      await open('退出心动模式')
      await js('clickKey("player__next")')
      await wait('songId() === "wy_72" && navigator.mediaSession.playbackState === "playing"')
      await open('心动模式')
      await wait('mode().ariaLabel.includes("剩余")')
      await js('clickKey("player__next")')
      await wait('songId() === "wy_100" && navigator.mediaSession.playbackState === "playing"')
      await wait(async() => (await read('playInfo'))?.index === 1 && (await read('heartQueue'))?.history.length === 2)
      return
    }
    await wait('songId() === "wy_100" && mode().ariaLabel.includes("剩余 28 首")')
    assert.equal(batch, 0)
    assert.equal(await js('lxData.playMusicInfo.playSource'), 'heart')
    if (resume === 'resume-paused') {
      assert.equal(await js('navigator.mediaSession.playbackState'), 'paused')
      assert.ok(await js('document.querySelector("#player").innerText.includes("00:17")'))
      await wait('rowSong(0)?.innerText.includes("测试歌曲 100") && rowSong(1)?.innerText.includes("测试歌曲 102")')
      await capture(wc, 'heart-resumed')
      await js('queueClose().click(); clickKey("player__play")')
      await wait(() => global.lx.player_status.progress > 17 && global.lx.player_status.progress < 20)
      await pauseAt(23)
      return
    }
    await wait('navigator.mediaSession.playbackState === "playing"')
    await wait(() => global.lx.player_status.progress > 23 && global.lx.player_status.progress < 27)
    await js('clickKey("player__next")')
    await wait('songId() === "wy_102" && navigator.mediaSession.playbackState === "playing"')
    await open('退出心动模式')
    await wait(async() => !await read('heartQueue') && !await read('heartProgress'))
    await js('clickKey("player__next")')
    await wait('!songId()')
    await js(`require('electron').ipcRenderer.invoke('player_list_music_add', {
      id: 'default', addMusicLocationType: 'bottom',
      musicInfos: [71, 72].map(id => ({
        id: 'wy_' + id, source: 'wy', name: 'Song ' + id, singer: 'LX Test', interval: '00:45',
        meta: { songId: id, picUrl: '${song(1).al.picUrl}', albumName: 'Album', qualitys: [], _qualitys: {} }
      }))
    })`)
    await wait('document.querySelector("#my-list .list-item")')
    await js('rightClick(document.querySelector("#my-list .list-item"))')
    await wait('findText("播放")')
    await js('findText("播放").click()')
    await wait('songId() === "wy_71" && navigator.mediaSession.playbackState === "playing"')
    await open('心动模式')
    await wait('mode().ariaLabel.includes("剩余")')
    await js('clickKey("player__next")')
    await wait('songId() === "wy_100" && navigator.mediaSession.playbackState === "playing"')
    await wait(async() => (await read('playInfo'))?.listId === 'default' && (await read('heartQueue'))?.history.length === 2)
  }
  async function checkMatch({ wc, js, wait, open, openQueue, hover, keyboard }) {
    await js('accountButton().click()')
    await wait('accountButton()?.textContent.trim() === "LX Test" && !document.querySelector("[data-lx-modal]")', 11000)
    // 只替换搜索响应。经真实 SDK 匹配，跳过同名但时长不同的版本。
    const songs = [{ ...song(72), name: song(73).name, dt: 52000 }, { ...song(73), dt: 42000 }]
    likes = [1]
    const server = require('node:http').createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200, result: { songs }, data: { resources: songs.map(simpleSongData => ({ baseInfo: { simpleSongData } })) },
      }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      await js(`
        const http = require('node:http')
        const request = http.request
        window.searchHosts = []
        window.listHeart = i => document.querySelectorAll('#my-list .list-item')[i]?.querySelector('[data-netease-like]')
        window.playHeart = () => document.querySelector('#player [data-netease-like]')
        http.request = require('node:https').request = (opt, cb) => {
          searchHosts.push(opt.hostname || opt.host)
          return request({ hostname:'127.0.0.1', port:${server.address().port}, path:'/', method:'POST' }, cb)
        }
        require('electron').ipcRenderer.invoke('player_list_music_add', {
          id: 'default', addMusicLocationType: 'bottom',
          musicInfos: ['测试歌曲 73', '无匹配曲目'].map((name, index) => ({
            id: 'kw_' + (index + 8), source: 'kw', name, singer: 'LX Test', interval: '00:45',
            meta: { songId: index + 8, picUrl: '${song(1).al.picUrl}', albumName: 'Album', qualitys: [], _qualitys: {} }
          }))
        })
      `)
      await wait('document.querySelectorAll("#my-list .list-item").length === 2')
      await wait('listHeart(0)?.ariaPressed === "false" && searchHosts.length === 2')
      assert.ok(await js('!!listHeart(1)'), '未匹配的行仍保留红心')
      await wait('listHeart(1).ariaLabel === i18n.t("likes_unmatched")')
      assert.deepEqual(await js('[listHeart(1).ariaDisabled, listHeart(1).ariaPressed, listHeart(0).offsetWidth === listHeart(1).offsetWidth]'), ['true', null, true])
      await hover('listHeart(1)')
      await wait('listHeart(1).querySelector("[role=tooltip]")?.textContent === i18n.t("likes_unmatched")')
      await capture(wc, 'unmatched-list')
      await hover('accountButton()')
      await js('listHeart(1).focus()')
      await wait('listHeart(1).querySelector("[role=tooltip]")')
      keyboard('Escape')
      await wait('!listHeart(1).querySelector("[role=tooltip]") && document.activeElement === listHeart(1)')
      keyboard('Space')
      await wait('listHeart(1).querySelector("[role=tooltip]")')
      await js('listHeart(1).click(); listHeart(1).click(); listHeart(1).blur()')
      assert.equal(await js('!!songId() || !!document.querySelector("#my-list .list-item.active")'), false)
      assert.deepEqual(writes, [])
      await js('listHeart(0).click()')
      await wait('listHeart(0).ariaPressed === "true"')
      assert.deepEqual(likes, [73, 1])
      assert.deepEqual(await js('defaultSongs()'), ['kw_8', 'kw_9'])
      await capture(wc, 'like-match')
      await js('rightClick(document.querySelector("#my-list .list-item"))')
      await wait('findText("播放")')
      await js('findText("播放").click()')
      await wait('songId() === "kw_8" && navigator.mediaSession.playbackState === "playing"')
      await wait('playHeart()?.ariaPressed === "true"')
      await js('fire(playHeart(), "Enter")')
      await wait('listHeart(0).ariaPressed === "false" && playHeart().ariaPressed === "false"')
      assert.deepEqual(writes.map(({ id, like }) => [id, like]), [['73', true], ['73', false]])
      assert.deepEqual(likes, [1])
      await js('app_event.setProgress(12)')
      await wait(() => global.lx.player_status.progress >= 12)
      await wait('out.length >= 2')
      const plays = await js('out.length')
      await open('心动模式')
      await wait('mode().ariaLabel.includes("剩余")')
      assert.deepEqual(recommendationSeeds, ['73'])
      assert.equal(await js('out.length'), plays)
      assert.ok(global.lx.player_status.progress >= 12)
      assert.ok(await js('songId() === "kw_8" && !document.querySelector("[data-lx-modal]")'))
      await js('app_event.setProgress(44)')
      await wait('songId() === "wy_100" && navigator.mediaSession.playbackState === "playing"')
      await open('退出心动模式')
      await js('clickKey("player__next")')
      await wait('songId() === "kw_9" && navigator.mediaSession.playbackState === "playing"')
      await js('clickKey("player__pause"); app_event.setProgress(17)')
      await wait('navigator.mediaSession.playbackState === "paused"')
      await wait('playHeart()?.ariaLabel === i18n.t("likes_unmatched")')
      await hover('playHeart()')
      await wait('playHeart().querySelector("[role=tooltip]")?.offsetWidth > 0')
      await capture(wc, 'unmatched-player')
      await js('playHeart().click(); clickKey("player__pic_tip")')
      const detailHeart = 'document.querySelector("[data-detail-controls] [data-netease-like]")'
      await wait(detailHeart + '?.ariaLabel === i18n.t("likes_unmatched")')
      await delay(650)
      await hover(detailHeart)
      await wait(detailHeart + '.querySelector("[role=tooltip]")?.offsetWidth > 0')
      await capture(wc, 'unmatched-detail')
      await js('[...document.querySelectorAll("button")].find(b => b.ariaLabel===i18n.t("player__hide_detail_tip")).click()')
      await wait('!detailMode()')
      await open('心动模式')
      await wait('mode().ariaLabel.includes("剩余")')
      assert.deepEqual(recommendationSeeds, ['73', '1'])
      assert.deepEqual(await js('searchHosts'), Array(4).fill('interface.music.163.com'))
      assert.ok(await js('songId() === "kw_9" && navigator.mediaSession.playbackState === "paused" && document.querySelector("#player").innerText.includes("00:17")'))
      await openQueue()
      await wait('queue()?.innerText.includes("初夏 · 演示") && rowSong(0)?.innerText.includes("无匹配曲目") && rowSong(1)?.innerText.includes("测试歌曲 200")')
      await delay(220)
      await hover('rowSong(0)')
      await hover('row(0).querySelector("[data-netease-like]")')
      await wait('visibleTip() === i18n.t("likes_unmatched")')
      await capture(wc, 'unmatched-queue')
      assert.equal(writes.length, 2)
      await js('queueClose().click(); clickKey("player__next")')
      await wait('songId() === "wy_200" && navigator.mediaSession.playbackState === "playing"')
      // 两张歌单即使曲目和顺序完全相同，也不能沿用另一张歌单的选区。
      await js(`(async () => {
        const ipc = require('electron').ipcRenderer
        const musicInfos = await ipc.invoke('player_list_music_get', 'default')
        await ipc.invoke('player_list_music_add', { id: 'love', addMusicLocationType: 'bottom', musicInfos })
        const first = document.querySelector('#my-list .list-item')
        const mac = process.platform === 'darwin'
        first.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: mac, ctrlKey: !mac, bubbles: true }))
      })()`)
      await wait('document.querySelectorAll("#my-list .list-item.active").length === 2')
      await js('findText("我的收藏").click()')
      await wait('findText("我的收藏").ariaSelected === "true" && document.querySelectorAll("#my-list .list-item").length === 2')
      assert.equal(await js('document.querySelectorAll("#my-list .list-item.active").length'), 0)
      await js('rightClick(document.querySelector("#my-list .list-item"))')
      await wait('findText("移除")')
      await js('findText("移除").click()')
      await wait('document.querySelectorAll("#my-list .list-item").length === 1 && document.querySelector("#my-list .list-item").innerText.includes("无匹配曲目")')
      assert.deepEqual(await js('defaultSongs()'), ['kw_8', 'kw_9'])
      const requests = await js('searchHosts.length')
      await js(`require('electron').ipcRenderer.invoke('player_list_music_add', {
        id: 'love', addMusicLocationType: 'bottom',
        musicInfos: [{ id: 'local_1', source: 'local', name: '本地歌曲', singer: 'LX Test', interval: '00:45',
          meta: { filePath: ${JSON.stringify(file)}, albumName: 'Album' } }]
      })`)
      await wait('listHeart(1)?.ariaLabel === i18n.t("likes_local") && listHeart(1).ariaDisabled === "true"')
      await js('listHeart(1).click()')
      await delay(400)
      assert.equal(await js('searchHosts.length'), requests)
      await js('location.hash = "#/download"')
      const downloadHeart = 'document.querySelector("#view .list-item [data-netease-like]")'
      await wait(downloadHeart + '?.ariaPressed === "false"')
      await js('window.dispatchEvent(new Event("offline"))')
      await hover(downloadHeart)
      await wait(downloadHeart + '.querySelector("[role=tooltip]")?.textContent === i18n.t("likes_cached")')
      await capture(wc, 'download-offline')
      await js(downloadHeart + '.click()')
      assert.equal(writes.length, 2)
    } finally {
      server.close()
    }
  }
  async function checkQueue({ wc, js, wait, openQueue, keyboard, clickAt, hover, open, playDownload }) {
    const playing = async id => wait('songId() === "wy_' + id + '" && navigator.mediaSession.playbackState === "playing"')
    const command = async(index, action) => {
      await js('rightClick(document.querySelectorAll("#my-list .list-item")[' + index + '])')
      await wait('findText("' + action + '")')
      await js('findText("' + action + '").click()')
    }
    await openQueue()
    await wait('queue().innerText.includes("播放列表空空如也") && findText("发现音乐")')
    assert.ok(await js('findText("清空").disabled && queueButton().ariaLabel === "播放列表"'))
    await js('findText("清空").click()')
    assert.ok(!await js('document.querySelector("[data-lx-modal]")'))
    await delay(200)
    await hover('queue().querySelector("h2")')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    await js('queueButton().click()')
    await wait('!queue()')
    await js(`
      window.songs = () => require('electron').ipcRenderer.invoke('player_list_music_get', 'default')
      window.trackName = index => rowSong(index)?.querySelector('span > span').textContent
      window.toggles = []
      app_event.on('musicToggled', () => toggles.push(songId()))
      window.endedSongs = []
      app_event.on('playerEnded', () => endedSongs.push(songId()))
      require('electron').ipcRenderer.invoke('player_list_music_add', {
        id: 'default', addMusicLocationType: 'bottom',
        musicInfos: Array.from({length: 1200}, (_, n) => ({
          id: 'wy_' + (n + 1), source: 'wy', name: 'Song ' + (n + 1),
          singer: n === 1 ? '很长的歌手名 Artist '.repeat(20) : 'LX Test', interval: '00:45',
          meta: { songId: n + 1, picUrl: '${song(1).al.picUrl}', albumName: 'Album', qualitys: [], _qualitys: {} }
        }))
      })
    `)
    await wait('document.querySelectorAll("#my-list .list-item").length > 5')
    const snapshot = await js('songs()')
    await require('../song-table.cjs')({ js, wait, key: keyboard, capture, wc }, 'personal')
    await js(`
      for (const row of [...document.querySelectorAll('#my-list .list-item')].slice(0, 2)) {
        row.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }))
      }
      true
    `)
    await wait('document.querySelectorAll("#my-list .list-item.active").length === 2')
    await js('rightClick(document.querySelectorAll("#my-list .list-item")[2])')
    await wait('rowMenu() && menuLabels().includes("移除")')
    assert.ok(await js('menuLabels().includes("加入歌单") && !menuLabels().some(label => label.includes("2 首"))'))
    await js('tableRow().querySelector("[aria-label=加入歌单]").click()')
    await wait('!rowMenu() && document.querySelector("[data-lx-modal] h2")?.textContent.includes("Song 1")')
    await js('document.querySelector("[data-lx-modal] header button").click()')
    await wait('!document.querySelector("[data-lx-modal]")')
    for (const [action, title, target] of [
      ['加入歌单（2 首）', '收藏已选的 2 首歌曲到...', '把这些歌曲收藏到「我的收藏」'],
      ['移动到...（2 首）', '移动已选的 2 首歌曲到...', '把这些歌曲移动到「我的收藏」'],
    ]) {
      await command(0, action)
      await wait(`document.querySelector('[data-lx-modal] h2')?.textContent.trim() === ${JSON.stringify(title)} && document.querySelector('[data-lx-modal] button[aria-label="${target}"]') && !document.querySelector('[data-lx-modal] .animated')`)
      await capture(wc, action.startsWith('加入歌单') ? 'multiple-collect' : 'multiple-move')
      await js('document.querySelector("[data-lx-modal] header button").click()')
      await wait('!document.querySelector("[data-lx-modal]")')
    }
    await js('document.querySelectorAll("#my-list .list-item")[2].click()')
    await command(0, '播放')
    await playing(1)
    // 浏览长列表时查看歌词，收起后保持滚动位置并继续播放。
    const scroll = 'document.querySelector("#my-list .list-item").closest(".scroll")'
    await js(scroll + '.scrollTop = 2100')
    await wait(scroll + '.scrollTop === 2100')
    await js('clickKey("player__pic_tip")')
    await wait('document.querySelector("[data-detail-controls]")')
    keyboard('Escape')
    await wait('!document.querySelector("[data-detail-controls]") && document.activeElement.matches("[data-detail-trigger]")')
    assert.equal(await js(scroll + '.scrollTop'), 2100)
    await playing(1)
    await js(scroll + '.scrollTop = 0')
    await wait('document.querySelector("#my-list .list-item").innerText.includes("Song 1")')
    for (const index of [3, 3, 5]) await command(index, '稍后播放')
    await openQueue()
    await wait('trackName(1) === "Song 4" && trackName(2) === "Song 4" && trackName(3) === "Song 6"')
    await delay(200)
    assert.ok(await js('!queue().querySelector("footer") && !findText("定位当前")'))
    assert.ok(await js('!queue().querySelector("[title]") && !row(0).querySelector("[aria-label=从播放列表移除]")'))
    assert.ok(await js('!rowPlay(2).querySelector("svg").getBoundingClientRect().width && rowPlay(2).innerText === "03"'))
    await hover('rowSong(4).querySelector("small")')
    await wait('visibleTip() === rowSong(4).querySelector("small").textContent.trim()')
    assert.ok(await js(`(() => {
      const tip = queue().querySelector('[role=tooltip]').getBoundingClientRect()
      const song = row(4).getBoundingClientRect()
      return (tip.bottom <= song.top || tip.top >= song.bottom) && tip.right <= queue().getBoundingClientRect().right
    })()`))
    await capture(wc, 'queue-long-tip')
    await hover('queue().querySelector("[role=tooltip]")')
    keyboard('Escape')
    await wait('!visibleTip() && queue()')
    const songPoint = await hover('rowSong(2).querySelector("span > span")')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    assert.ok(await js(`rowPlay(2).querySelector('svg').getBoundingClientRect().width &&
      rowPlay(2).getBoundingClientRect().right <= rowSong(2).getBoundingClientRect().left &&
      [...row(2).querySelectorAll('button[aria-label]')].every(b => b.offsetWidth >= 24)`))
    await capture(wc, 'queue-hover')
    clickAt(songPoint.x, songPoint.y)
    await wait('rowSong(2).ariaPressed === "true"')
    assert.equal(await js('songId()'), 'wy_1')
    const removePoint = await hover('row(2).querySelector("[aria-label=从播放列表移除]")')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    clickAt(removePoint.x, removePoint.y)
    await wait('trackName(2) === "Song 6"')
    assert.equal(await js('visibleTip()'), '')
    // 由 Chromium 根据实际坐标和 CSS 命中拖动源，截获后在同一窗口内完成投放。
    const [from, to] = await js(`[2, 1].map(i => {
      const r = row(i).getBoundingClientRect()
      return { x: r.left + 60, y: r.top + 12 }
    })`)
    wc.debugger.attach()
    try {
      const send = (method, data) => wc.debugger.sendCommand('Input.' + method, data)
      await send('setInterceptDrags', { enabled: true })
      let data
      wc.debugger.on('message', (_, method, params) => {
        if (method === 'Input.dragIntercepted') data = params.data
      })
      await send('dispatchMouseEvent', { type: 'mouseMoved', ...from })
      await send('dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 })
      await send('dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 })
      await wait(() => data)
      for (const type of ['dragEnter', 'dragOver', 'drop']) await send('dispatchDragEvent', { type, data, ...to })
      await send('dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 })
    } finally {
      wc.debugger.detach()
    }
    await wait('trackName(1) === "Song 6" && trackName(2) === "Song 4"')
    await js('rightClick(row(4))')
    await wait('findText("下一首播放")')
    assert.ok(await js('findText("收藏") && findText("从播放列表移除") && findText("播放")'))
    await capture(wc, 'ordinary-context')
    keyboard('Escape')
    await wait('!findText("下一首播放") && document.activeElement === rowSong(4)')
    const morePoint = await hover('row(4).querySelector("[aria-label^=歌曲操作]")')
    clickAt(morePoint.x, morePoint.y)
    await wait('findText("下一首播放")')
    assert.ok(await js('!findText("收藏") && !findText("从播放列表移除") && document.activeElement === findText("下一首播放")'))
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    await hover('row(4).querySelector("[aria-label=从播放列表移除]")')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    await capture(wc, 'ordinary-menu')
    await js('findText("下一首播放").click()')
    await wait('trackName(1) === "Song 3" && trackName(2) === "Song 6"')
    for (const id of [3, 6, 4, 2]) {
      await js('clickKey("player__next")')
      await playing(id)
      assert.ok(await js('queue() && queueButton().ariaExpanded === "true"'))
    }
    await wait('row(2)?.ariaCurrent === "true"')
    await js('rightClick(row(2))')
    await wait('findText("收藏")')
    assert.ok(await js('!findText("下一首播放") && !findText("从播放列表移除")'))
    keyboard('Escape')
    await wait('!findText("收藏")')
    await hover('rowSong(2)')
    const addPoint = await hover('row(2).querySelector("[aria-label=收藏]")')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    await capture(wc, 'queue-collect')
    clickAt(addPoint.x, addPoint.y)
    await wait('document.querySelector("[data-lx-modal] header button")')
    assert.equal(await js('visibleTip()'), '')
    await delay(450)
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]") && queue()')
    await js('rowSong(2).focus()')
    keyboard('Down')
    await wait('rowSong(3) === document.activeElement')
    keyboard('Enter')
    await playing(4)
    await js('queue().querySelector(".virtualized-list").scrollTop = 52000')
    await wait('row(1000) && !row(3)')
    await js('clickKey("player__next")')
    await playing(5)
    await delay(150)
    assert.ok(await js('!!row(1000)'))
    const playPoint = await hover('rowPlay(1000)')
    await delay(950)
    assert.equal(await js('visibleTip()'), '')
    clickAt(playPoint.x, playPoint.y)
    await playing(1001)
    assert.equal(await js('visibleTip()'), '')
    console.log('PASS queue shortcuts, menu contents, delayed tips and clipped text')
    await js('queue().querySelector(".virtualized-list").scrollTop = 0')
    await wait('row(0)')
    clickAt(340, 250)
    await wait('!queue()')
    await openQueue()
    await wait('row(1000)?.ariaCurrent === "true" && row(998)')
    await delay(250)
    await capture(wc, 'ordinary-long')
    const mode = async value => {
      await js('mode().focus(); fire(mode(), "Enter")')
      const button = 'document.querySelector(\'[aria-hidden=false] button[aria-label="' + value + '"]\')'
      await wait(button)
      await js(button + '.click()')
      await wait('mode().ariaLabel === "' + value + '" && queue()')
    }
    const end = async expected => {
      const previous = await js('[endedSongs.length, toggles.length, songId()]')
      await js('app_event.setProgress(44.5)')
      await wait('endedSongs.length === ' + (previous[0] + 1))
      if (expected) {
        await wait('toggles.length === ' + (previous[1] + 1))
        await playing(expected)
      } else {
        await delay(300)
        assert.deepEqual(await js('[toggles.length, songId()]'), previous.slice(1))
      }
    }
    await mode('顺序播放')
    await end(1002)
    await mode('单曲循环播放')
    await end(1002)
    await mode('列表循环播放')
    await end(1003)
    await mode('列表随机播放')
    await js('queueClose().click()')
    await wait('!queue()')
    await openQueue()
    await wait('row(0)?.ariaCurrent === "true" && row(1)')
    const predicted = await js('Number(trackName(1).split(" ")[1])')
    await js('queueClose().click()')
    await wait('!queue()')
    await openQueue()
    await wait('trackName(1) === "Song ' + predicted + '"')
    await end(predicted)
    await js('clickKey("player__prev")')
    await playing(1003)
    await js('clickKey("player__next")')
    await playing(predicted)
    await mode('禁用歌曲切换')
    await end(null)
    await mode('列表循环播放')
    await js('clickKey("player__next")')
    await playing(({ 1: 3, 3: 2, 2: 4 })[predicted] ?? predicted % 1200 + 1)
    await open('心动模式')
    await wait('queue()?.ariaLabel === "心动列表" && row(1) && !document.querySelector("[data-lx-modal]")', 15000)
    assert.ok(await js('!findText("清空") && !findText("定位当前")'))
    await js('findText("退出心动模式").click()')
    // 面板标题先于虚拟列表更新，等普通曲目重新定位后再比较取消前后的列表。
    await wait('queue()?.ariaLabel === "播放列表" && queue().querySelector("[aria-current=true]") && !queue().innerText.includes("测试歌曲")')
    const { port1, port2 } = new (require('electron').MessageChannelMain)()
    let lyricInfo
    port1.on('message', ({ data }) => {
      if (data.action === 'set_info') lyricInfo = data.data
    })
    port1.start()
    wc.postMessage('winMain_process_new_desktop_lyric_client', null, [port2])
    port1.postMessage({ action: 'get_info' })
    await wait(() => !!lyricInfo?.id)
    const askClear = async() => {
      await js('findText("清空").focus()')
      keyboard('Enter')
      await wait('document.querySelector("[role=dialog]")?.ariaLabel === "清空播放列表？" && document.activeElement === findText("取消")')
      assert.deepEqual(await js('[...document.querySelectorAll("[role=dialog] button")].map(el => el.innerText)'), ['取消', '确认'])
    }
    const confirmClear = async() => {
      await askClear()
      await js('findText("确认").click()')
      await wait('!document.querySelector("[data-lx-modal]") && findText("清空")?.disabled && document.activeElement === findText("发现音乐")')
      await wait('!songId() && !navigator.mediaSession.metadata && navigator.mediaSession.playbackState === "none"')
      assert.ok(await js('!lxData.musicInfo.pic && !lxData.musicInfo.lrc && !row(0)'))
      assert.equal(await js('queue().querySelector("header span").textContent'), '0')
      await wait(() => lyricInfo.id === null && !lyricInfo.name && !lyricInfo.lrc && !lyricInfo.isPlay)
      assert.ok(!global.lx.player_status.name && !global.lx.player_status.lyric && !global.lx.player_status.duration)
    }
    const snapshotPlayback = () => js(`[songId(), out.length, navigator.mediaSession.playbackState,
      queue().querySelector('header span').textContent,
      [...queue().querySelectorAll('[data-index]')].map(row => row.querySelector('button[aria-pressed]').textContent)]`)
    const before = await snapshotPlayback()
    const point = await hover('findText("清空")')
    await capture(wc, 'playlist-clear-hover')
    clickAt(point.x, point.y)
    await wait('document.activeElement === findText("取消")')
    await capture(wc, 'playlist-confirm')
    keyboard('Tab')
    await wait('document.activeElement === findText("确认")')
    keyboard('Tab')
    await wait('document.activeElement === findText("取消")')
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]") && document.activeElement === findText("清空")')
    await askClear()
    keyboard('Enter')
    await wait('!document.querySelector("[data-lx-modal]") && document.activeElement === findText("清空")')
    assert.deepEqual(await snapshotPlayback(), before)
    await confirmClear()
    await capture(wc, 'playlist-empty')
    assert.deepEqual(await js('songs()'), snapshot)
    await js('queueClose().click()')
    await wait('!queue()')
    await playDownload(false)
    await js('clickKey("player__pause")')
    await wait('navigator.mediaSession.playbackState === "paused"')
    const readProgress = () => js('require("electron").ipcRenderer.invoke("winMain_get_data","playInfo")')
    await wait(async() => (await readProgress())?.listId === 'download')
    await js('clickKey("player__pic_tip")')
    await wait('document.querySelector("[data-detail-controls] [data-queue-trigger]")')
    await delay(500)
    await js('document.querySelector("[data-detail-controls] [data-queue-trigger]").click()')
    await wait('row(0)?.ariaCurrent === "true" && !row(1) && queue().innerText.includes("下载列表")')
    await js('app_event.setProgress(16)')
    await confirmClear()
    assert.ok(await js('document.querySelector("#view .list-item").innerText.includes("Download test")'))
    assert.ok(fs.existsSync(file))
    assert.equal(await readProgress(), null)
    await wait('!document.querySelector("[data-detail-controls]") && queue()')
    await capture(wc, 'playlist-detail-empty')
    port1.close()
    await checkDiscover({ wc, js, wait, openQueue, hover, clickAt })
    await delay(2100)
    assert.equal(await readProgress(), null)
    console.log('PASS ordinary queue, 1200 tracks, edits, five real ended events and source protection')
  }
  async function checkDiscover({ wc, js, wait, openQueue, hover, clickAt }) {
    const discover = async() => {
      await wait('queue()?.getAnimations().length === 0 && findText("发现音乐")')
      const point = await hover('findText("发现音乐")')
      clickAt(point.x, point.y)
      await wait('!queue()')
    }
    const item = song(73)
    const playlist = {
      id: 17,
      name: 'Discovery test',
      creator: { nickname: 'Test' },
      coverImgUrl: 'data:image/jpeg;base64,' + avatarImage.toString('base64'),
      playCount: 10,
      trackCount: 1,
      tracks: [item],
      trackIds: [{ id: 73 }],
    }
    const server = require('node:http').createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        code: 200, playlist, playlists: [playlist], total: 1, privileges: [item.privilege], sub: [], categories: {}, tags: [],
      }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      await js(`
        const http = require('node:http')
        const request = http.request
        http.request = require('node:https').request = (opt, cb) => request({ hostname:'127.0.0.1', port:${server.address().port}, path:'/', method:'POST' }, cb)
        require('electron').ipcRenderer.send('winMain_save_data', { path: 'songListSetting', data: { source: 'wy', tagId: '民谣', sortId: 'hot' } })
        true
      `)
      await discover()
      const home = 'location.hash.startsWith("#/songList/list?") && !queue() && !detailMode() && document.querySelector("#view h4")?.textContent === "Discovery test"'
      await wait(home)
      const route = await js('decodeURIComponent(location.hash)')
      for (const part of ['source=wy', 'tagId=民谣', 'sortId=hot', 'page=1']) assert.ok(route.includes(part))
      await capture(wc, 'playlist-discover')
      await openQueue()
      await discover()
      await wait(home)
      assert.equal(await js('decodeURIComponent(location.hash)'), route)
      await js('document.querySelector("#view h4").click()')
      await wait('location.hash.startsWith("#/songList/detail?") && findText("心动播放")')
      await openQueue()
      await discover()
      await wait(home)
      assert.ok(await js('!songId() && !navigator.mediaSession.metadata && !mode().ariaLabel.includes("心动模式")'))
      console.log('PASS discover from downloads, browse page and saved playlist detail')
    } finally {
      server.close()
    }
  }
  async function checkRecovery({ js, wait, open, openQueue }) {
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
      await openQueue()
      await wait('queue()?.innerText.includes("正在补充推荐")')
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
        assert.equal(await js('queue().ariaLabel'), '播放列表')
        await js('queueClose().click()')
        await wait('!queue()')
      }
    }
    console.log('PASS account switch, exit and replace after end')
  }
  require('../../dist/main.js')
}

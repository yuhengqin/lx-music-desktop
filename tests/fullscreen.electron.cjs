// 构建主进程和渲染进程后运行 node tests/fullscreen.electron.cjs。需要可切换原生全屏的桌面。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')

if (!process.versions.electron) {
  for (const startInFullscreen of [true, false]) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lx-fullscreen-test-'))
    try {
      const setting = {
        version: '2.1.0',
        'common.startInFullscreen': startInFullscreen,
        'common.windowSizeId': 3,
        'common.transparentWindow': !startInFullscreen,
        'common.isAgreePact': true,
        'common.showChangeLog': false,
        'common.tryAutoUpdate': false,
        'search.isShowHotSearch': false,
        'tray.enable': false,
      }
      fs.mkdirSync(path.join(dir, 'LxDatas'))
      fs.writeFileSync(path.join(dir, 'LxDatas/config_v2.json'), JSON.stringify({ setting }))
      fs.writeFileSync(path.join(dir, 'LxDatas/data.json'), JSON.stringify({ viewPrevState: { url: '/list' } }))
      const run = require('node:child_process').spawnSync(require('electron'), [
        '--user-data-dir=' + dir, '--mute-audio', __filename,
      ], { timeout: 45000, env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir, LX_FULLSCREEN_DIR: dir, LX_FULLSCREEN_START: String(startInFullscreen) }, stdio: 'inherit' })
      assert.equal(run.status, 0, String(run.error?.message ?? run.status))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
} else {
  const dir = process.env.LX_FULLSCREEN_DIR
  assert.ok(dir && path.basename(dir).startsWith('lx-fullscreen-test-') && dir === process.env.HOME)
  const { app, globalShortcut, safeStorage, screen } = require('electron')
  for (const key of ['appData', 'userData', 'sessionData', 'logs', 'downloads']) app.setPath(key, dir)
  app.setAsDefaultProtocolClient = () => false
  globalShortcut.register = () => false
  safeStorage.isAsyncEncryptionAvailable = async() => false
  const { MockAgent, setGlobalDispatcher } = require('undici')
  const mock = new MockAgent()
  mock.disableNetConnect()
  setGlobalDispatcher(mock)
  app.on('web-contents-created', (_, wc) => {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) => done({ cancel: true }))
  })

  async function run(win) {
    const wc = win.webContents
    const start = process.env.LX_FULLSCREEN_START === 'true'
    assert.equal(global.lx.appSetting['common.startInFullscreen'], start)
    const original = win.getNormalBounds()
    const area = screen.getDisplayMatching(original).workArea
    const checkBounds = (bounds, width, height) => {
      assert.equal(bounds.width, Math.min(width, area.width))
      assert.equal(bounds.height, Math.min(height, area.height))
      assert.ok(bounds.x >= area.x && bounds.x + bounds.width <= area.x + area.width)
      assert.ok(bounds.y >= area.y && bounds.y + bounds.height <= area.y + area.height)
    }
    checkBounds(original, 1114, 718)

    const macTitlebar = process.platform === 'darwin' && require('../dist/mac-titlebar.node')
    const check = async(fullscreen, bounds, simulatedInset) => {
      const drag = fullscreen ? 'no-drag' : 'drag'
      const expected = [fullscreen, drag, drag]
      let actual
      for (let i = 0; i < 100; i++) {
        actual = await wc.executeJavaScript(`document.querySelector('#toolbar') && [
          document.documentElement.classList.contains('fullscreen'),
          ...['#toolbar', '#left'].map(s => getComputedStyle(document.querySelector(s)).webkitAppRegion),
        ]`)
        if (actual && expected.every((v, i) => v === actual[i])) break
        await delay(40)
      }
      assert.deepEqual(actual, expected)
      assert.equal(win.isFullScreen(), fullscreen)
      const readLayout = () => wc.executeJavaScript(`(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect()
        return {
          top: rect('#container').top,
          firstControl: Math.min(rect('#toolbar input').top, rect('#toolbar button').top, rect('#left a svg').top),
          bottom: rect('#player').bottom,
          height: innerHeight,
          transparent: document.documentElement.classList.contains('transparent'),
        }
      })()`)
      let layout = await readLayout()
      const shadow = layout.transparent ? 8 : 0
      let inset = shadow
      if (macTitlebar && fullscreen) {
        // 进入全屏的事件可能早于标题栏动画结束，等待页面与实际窗口位置一致。
        const number = Number(win.getMediaSourceId().split(':')[1])
        for (let i = 0; i < 60; i++) {
          inset = simulatedInset ?? macTitlebar.measure(number) / wc.getZoomFactor()
          if (layout.top === inset) break
          await delay(40)
          layout = await readLayout()
        }
      }
      assert.equal(layout.top, inset)
      assert.ok(layout.firstControl >= inset, '导航、搜索框和侧栏图标须在系统标题栏下方')
      assert.equal(layout.bottom, layout.height - shadow, '顶部避让不应挤出播放栏')
      if (!fullscreen) {
        assert.equal(win.isMovable(), true)
        assert.equal(win.isResizable(), false)
        assert.deepEqual(win.getBounds(), bounds)
      }
    }
    const key = keyCode => {
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode })
    }
    const transition = async(event, trigger) => {
      const done = once(win, event, { signal: AbortSignal.timeout(8000) })
      trigger()
      await done
    }
    const reload = async() => {
      const done = once(wc, 'did-finish-load')
      wc.reload()
      await done
    }

    await once(win, start ? 'enter-full-screen' : 'show', { signal: AbortSignal.timeout(12000) })
    await check(start, original)
    if (start) {
      if (macTitlebar) {
        assert.equal(win.getTitle(), 'LX Music')
        const checkTitle = async(code, expected) => {
          await wc.executeJavaScript(code)
          for (let i = 0; i < 60 && win.getTitle() !== expected; i++) await delay(40)
          assert.equal(win.getTitle(), expected)
        }
        await checkTitle("Object.assign(lxData.musicInfo, { id: 'a', name: '有何不可', singer: '许嵩' }); app_event.musicToggled()", '有何不可 - 许嵩')
        await checkTitle("Object.assign(lxData.musicInfo, { id: 'b', name: '纯音乐', singer: '' }); app_event.musicToggled()", '纯音乐')
        await checkTitle('app_event.stop()', 'LX Music')
        // 这台机器的系统偏好可能让标题栏始终可见，单独覆盖部分展开、收起和重新展开。
        for (const topInset of [14, 0, 28]) {
          wc.send('winMain_fullscreen_changed', { fullscreen: true, topInset })
          await check(true, undefined, topInset)
        }
        await wc.executeJavaScript("require('electron').ipcRenderer.send('winMain_get_fullscreen')")
        await check(true)
      }
      await transition('leave-full-screen', () => key('Escape'))
      await check(false, original)
      // 重载后启动偏好仍为全屏，实际窗口已退出。
      await reload()
      await check(false, original)
    }
    win.setPosition(area.x + Math.min(10, area.width - original.width), area.y + Math.min(10, area.height - original.height))
    const moved = win.getBounds()
    await transition('enter-full-screen', () => key('F11'))
    await check(true)
    if (!start) {
      await reload()
      await check(true)
    }
    // 模拟系统触发退出，不经过渲染进程的切换请求。
    await transition('leave-full-screen', () => win.setFullScreen(false))
    await check(false, moved)
    // 调大窗口也不能让右边或底边落在工作区外，且不能覆盖用户的尺寸偏好。
    await wc.executeJavaScript("require('electron').ipcRenderer.invoke('common_set_app_setting', { 'common.windowSizeId': 6 })")
    const large = win.getBounds()
    checkBounds(large, 1700, 1070)
    await transition('enter-full-screen', () => key('F11'))
    await check(true)
    await transition('leave-full-screen', () => key('F11'))
    await check(false, large)
    assert.equal(global.lx.appSetting['common.windowSizeId'], 6)
    console.log('PASS fullscreen, startInFullscreen =', start)
  }

  app.once('browser-window-created', (_, win) => {
    win.once('ready-to-show', () => {
      run(win).then(() => app.exit(0), error => {
        console.error(error)
        app.exit(1)
      })
    })
  })
  require('../dist/main.js')
}

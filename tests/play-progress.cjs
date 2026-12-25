// 借用心动模式测试的隔离播放器和 45 秒本地音频。
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

module.exports = async({ wc, js, wait, keyboard, playDownload, hover, capture }) => {
  const bar = 'document.querySelector("[data-seek-bar]")'
  const mini = 'document.querySelector("#player [role=button][aria-expanded]")'
  const tip = 'document.querySelector("#root > [role=tooltip][aria-hidden=false]")'
  const preview = () => js(tip + '?.textContent.trim()')
  await hover(bar)
  await delay(320)
  assert.equal(await preview(), undefined)
  // 捕获本次播放的真实媒体元素，验证 waiting 后的按钮和系统控制仍能暂停。
  await js(`{
    const AudioClass = window.Audio
    window.Audio = function(...args) {
      const audio = new AudioClass(...args)
      audio.addEventListener('playing', () => { window.testAudio = audio }, { once: true })
      window.Audio = AudioClass
      return audio
    }
    true
  }`)
  await playDownload(false)
  assert.ok(await js(`(async() => {
    testAudio.dispatchEvent(new Event('waiting'))
    await Promise.resolve()
    if (navigator.mediaSession.playbackState !== 'playing') return false
    clickKey('player__pause')
    return true
  })()`))
  await wait('testAudio.paused && navigator.mediaSession.playbackState === "paused"')
  await js('delete window.testAudio')
  console.log('PASS buffering pause via play bar')
  await js('window.seeks = []; app_event.on("setProgress", t => seeks.push(t)); true')

  wc.debugger.attach()
  const mouse = (type, x, y, buttons = 0) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), buttons,
    button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1,
  })
  const move = (x, y, down) => mouse('mouseMoved', x, y, down ? 1 : 0)
  const away = () => move(20, 30)
  const rect = el => js(el + '.getBoundingClientRect().toJSON()')
  const play = `document.querySelector('#player button[aria-label="' + i18n.t('player__play') + '"]')`
  const win = require('electron').BrowserWindow.fromWebContents(wc)
  win.setResizable(true)
  try {
    // 全宽进度条的透明操作区曾覆盖播放按钮上缘，点击后会跳到歌曲中点。
    for (const [width, height] of [[1280, 754], [828, 540]]) {
      win.setContentSize(width, height)
      await wait(`innerWidth === ${width} && innerHeight === ${height}`)
      const player = await rect('document.querySelector("#player")')
      const controls = await rect(play)
      const x = controls.left + controls.width / 2
      const y = controls.top + 1
      assert.ok(Math.abs(x - player.left - player.width / 2) < 1)
      assert.ok(Math.abs(controls.top + controls.height / 2 - player.top - player.height / 2) < 1)
      await move(x, y)
      await mouse('mousePressed', x, y, 1)
      await mouse('mouseReleased', x, y)
      assert.deepEqual(await js('seeks'), [])
      await wait('navigator.mediaSession.playbackState === "playing"')
      await js('clickKey("player__pause")')
      await wait('navigator.mediaSession.playbackState === "paused"')
      const firstControl = await js('Math.min(...[...document.querySelectorAll("#player button")].filter(b => b.offsetWidth).map(b => b.getBoundingClientRect().top))')
      assert.ok((await rect(bar)).bottom <= firstControl)
    }
    for (const style of ['full', 'middle', 'mini']) {
      await away()
      if (style === 'middle') {
        const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
        await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); lxData.appSetting["common.fontSize"] = 19')
      }
      await js(`lxData.appSetting['common.playBarProgressStyle'] = '${style}'; seeks.length = 0`)
      await wait(`document.querySelector('#player').dataset.progress === '${style}'`)
      if (style === 'mini') {
        const trigger = await rect(mini)
        await move(trigger.left + trigger.width / 2, trigger.top + trigger.height / 2)
        await wait(mini + '.ariaExpanded === "true"')
        await delay(200)
      }
      const r = await rect(bar)
      const x = fraction => Math.round(r.left + r.width * fraction)
      const y = Math.round(r.top + r.height / 2)
      await move(x(.1), y)
      await delay(60)
      assert.equal(await preview(), undefined)
      await move(x(.5), y)
      await wait(tip)
      assert.equal(await preview(), '00:22 / 00:45')
      await delay(140)
      await capture(wc, 'progress-' + style)
      const box = await rect(tip)
      assert.ok(Math.abs(box.left + box.width / 2 - x(.5)) < 1)
      const controls = await rect(play)
      assert.ok(box.bottom < controls.top)
      assert.equal(await js('getComputedStyle(' + tip + ').opacity'), '1')
      await move(x(.75), y)
      assert.equal(await preview(), '00:33 / 00:45')
      assert.deepEqual(await js('seeks'), [])
      if (style === 'full') {
        for (const point of [Math.ceil(r.left), Math.floor(r.right) - 1]) {
          await move(point, y)
          const bubble = await rect(tip)
          assert.ok(bubble.left >= 0 && bubble.right <= await js('innerWidth'))
          await capture(wc, 'progress-edge-' + point)
        }
      }
      await move(x(.5), y)
      await move(x(.5), box.top + box.height / 2)
      await delay(240)
      assert.equal(await preview(), '00:22 / 00:45')
      // 在轨道上关闭气泡，避免移出迷你浮层的收起计时器与下一次拖动竞争。
      await move(x(.5), y)
      keyboard('Escape')
      await wait('!' + tip)
      await move(x(.3), y)
      await mouse('mousePressed', x(.3), y, 1)
      assert.equal(await preview(), '00:13 / 00:45')
      await move(r.left - 15, y - 50, true)
      await delay(220)
      assert.equal(await preview(), '00:00 / 00:45')
      await move(x(.7), y, true)
      assert.equal(await preview(), '00:31 / 00:45')
      assert.deepEqual(await js('seeks'), [])
      await mouse('mouseReleased', x(.7), y)
      const seeks = await js('seeks')
      assert.equal(seeks.length, 1)
      assert.equal(Math.floor(seeks[0]), 31)
      await wait('document.querySelector("#player").innerText.includes("00:31")')
      await away()
      await delay(260)
      assert.equal(await preview(), undefined)
      if (style === 'full') {
        await move(x(.5), y)
        await away()
        await delay(200)
        assert.equal(await preview(), undefined)
        await move(x(.5), y)
        await mouse('mousePressed', x(.5), y, 1)
        await move(x(.8), y, true)
        keyboard('Escape')
        await wait('!' + tip)
        await mouse('mouseReleased', x(.8), y)
        assert.deepEqual(await js('seeks'), seeks)
      }
      console.log('PASS playback preview', style)
    }

    const trigger = await rect(mini)
    await move(trigger.left + trigger.width / 2, trigger.top + trigger.height / 2)
    await wait(mini + '.ariaExpanded === "true"')
    const mode = await rect('mode()')
    await move(mode.left + mode.width / 2, mode.top + mode.height / 2)
    await wait('mode().ariaExpanded === "true" && ' + mini + '.ariaExpanded === "false"')
    await away()
    await wait('mode().ariaExpanded === "false"')
    // 键盘打开的菜单保留焦点时，路过时间区域不能弹出进度条遮挡菜单。
    await js('mode().focus()')
    keyboard('Enter')
    await wait('mode().ariaExpanded === "true" && document.activeElement.ariaLabel === i18n.t("player__play_toggle_mode_list_loop")')
    await move(trigger.left + trigger.width / 2, trigger.top + trigger.height / 2)
    await delay(300)
    assert.equal(await js(mini + '.ariaExpanded'), 'false')
    assert.equal(await js('mode().ariaExpanded'), 'true')
    keyboard('Escape')
    await wait('mode().ariaExpanded === "false" && document.activeElement === mode()')
    await away()
    await js(mini + '.focus()')
    keyboard('Enter')
    await wait(mini + '.ariaExpanded === "true"')
    assert.equal(await preview(), undefined)
    keyboard('Escape')
    await wait(mini + '.ariaExpanded === "false"')

    // 详情页共用全宽进度条，底层的迷你样式不能再响应鼠标。
    const cover = 'document.querySelector("#player [data-detail-trigger]")'
    const topExit = `document.querySelector('header button[aria-label="' + i18n.t("player__hide_detail_tip") + '"]')`
    const page = await js('location.href')
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await js(`window.detailSlides = []
      document.addEventListener('animationstart', e => {
        if (e.target.querySelector(':scope > header [aria-keyshortcuts=Escape]')) detailSlides.push(e.animationName)
      }); true`)
    await js('clickKey("player__pic_tip"); seeks.length = 0')
    const footer = 'document.querySelector("[data-detail-controls]")'
    const detail = footer + '.querySelector("[data-seek-bar]")'
    const button = key => footer + '.querySelector(\'button[aria-label="\' + i18n.t("' + key + '") + \'"]\')'
    const bottomExit = button('player__hide_detail_tip')
    const more = button('player__more')
    const closed = async() => {
      await wait(`!${footer} && !${topExit} && document.activeElement === ${cover}`)
      assert.equal(await js('location.href'), page)
      assert.equal(await js('navigator.mediaSession.playbackState'), 'paused')
      assert.equal(await js(mini + '.ariaExpanded'), 'false')
    }
    const openDetail = async() => {
      await js('clickKey("player__pic_tip")')
      await wait(footer + ' && getComputedStyle(' + footer + ').opacity === "1"')
    }
    const clickPoint = async(x, y) => {
      await move(x, y)
      await mouse('mousePressed', x, y, 1)
      await mouse('mouseReleased', x, y)
    }
    const tools = 'document.getElementById("detail-tools")'
    const rate = 'document.getElementById("detail-rate")'
    const presets = tools + '.querySelector("[aria-labelledby=detail-rate-label]")'
    const ticks = presets + '.querySelectorAll("button")'
    await wait(footer + '?.dataset.progress === "full"')
    await wait('getComputedStyle(' + footer + ').opacity === "1"')
    for (const [width, height, font, themeId] of [[740, 510, 19, 'black'], [740, 660, 19, 'black'], [1280, 754, 16, 'green']]) {
      win.setContentSize(width, height)
      const theme = require('../src/common/theme/index.json').find(t => t.id === themeId).config
      await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); lxData.appSetting["common.fontSize"] = ' + font)
      await wait(`innerWidth === ${width} && innerHeight === ${height}`)
      await delay(450)
      const area = await rect(footer)
      const top = await rect(topExit)
      const bottom = await rect(bottomExit)
      const moreButton = await rect(more)
      assert.ok(top.left < 120 && top.top < 32 && top.width >= 32 && top.height >= 32)
      assert.equal(await js(`getComputedStyle(${topExit}.querySelector("svg")).opacity`), '1')
      assert.ok(await js('document.querySelector("#right").inert && document.querySelector("#left").inert'))
      const leftInset = bottom.left + bottom.width / 2
      assert.equal(leftInset, width - moreButton.right + moreButton.width / 2, '收起和更多按钮到窗口边缘应等距')
      assert.equal(bottom.y + bottom.height / 2, moreButton.y + moreButton.height / 2)
      if (width === 1280) assert.equal(leftInset, 40)
      if (width === 740) {
        await js('lxData.status.value = "正在加载播放链接…".repeat(3)')
        const status = await rect(footer + '.querySelector("[role=status]")')
        assert.ok(status.top >= bottom.bottom && status.bottom <= area.bottom)
        assert.equal((await rect(bottomExit)).x, bottom.x)
        await js('lxData.status.value = ""')
      }
      const center = await rect(button('player__play'))
      const track = await rect(detail)
      const queueButton = await rect(footer + '.querySelector("[data-queue-trigger]")')
      const time = await rect(more + '.parentElement.firstElementChild')
      assert.ok(queueButton.right <= time.left, '播放列表按钮不能覆盖播放时间')
      assert.ok(Math.abs(center.x + center.width / 2 - width / 2) < 1)
      assert.ok(Math.abs(center.y + center.height / 2 - area.y - area.height / 2) < 1)
      assert.equal(track.width, area.width)
      assert.ok(track.height >= 16 && track.bottom <= center.top)
      assert.ok(await js(`[...${footer}.querySelectorAll('button')].every(b => {
        const r = b.getBoundingClientRect()
        return r.width >= 28 && r.height >= 28 && r.left >= 0 && r.right <= innerWidth &&
          b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })`))
      await capture(wc, 'detail-' + themeId + '-' + height)
      if (height === 510) {
        await js('i18n.setLanguage("en-us")')
        await js(more + '.click()')
        await wait(tools + '.contains(document.activeElement)')
        await delay(220)
        assert.ok(await js(`[...${ticks}].every(b => {
          const r = b.getBoundingClientRect()
          return r.width >= 24 && r.height >= 24 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b
        })`))
        await capture(wc, 'detail-more-dark')
        keyboard('Escape')
        await wait(more + '.ariaExpanded === "false"')
        await js('i18n.setLanguage("zh-cn")')
      }
    }
    const r = await rect(detail)
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    await move(x, y)
    await wait(tip)
    assert.equal(await preview(), '00:22 / 00:45')
    assert.equal(await js('document.querySelectorAll("[data-seek-bar]").length'), 1)
    await delay(150)
    await capture(wc, 'detail-preview')
    assert.deepEqual(await js('seeks'), [])
    await mouse('mousePressed', x, y, 1)
    await mouse('mouseReleased', x, y)
    assert.deepEqual(await js('seeks.map(Math.floor)'), [22])
    await away()
    await wait('!' + tip)
    const volume = footer + '.querySelector("button[aria-label^=当前音量]")'
    const mute = 'document.getElementById("detail__volume_mute")'
    const volumeRect = await rect(volume)
    await move(volumeRect.x + volumeRect.width / 2, volumeRect.y + volumeRect.height / 2)
    await wait(mute + '.closest(\'[aria-hidden="false"]\')')
    await js('document.querySelector(\'label[for="detail__volume_mute"]\').click()')
    await wait(mute + '.checked && lxData.appSetting["player.isMute"]')
    await js('document.querySelector(\'label[for="detail__volume_mute"]\').click()')
    await wait('!' + mute + '.checked && !lxData.appSetting["player.isMute"]')
    keyboard('Escape')
    await wait(volume + '.ariaExpanded === "false"')
    await away()
    const modeRect = await rect('detailMode()')
    await move(modeRect.x + modeRect.width / 2, modeRect.y + modeRect.height / 2)
    await wait('detailMode().ariaExpanded === "true"')
    keyboard('Escape')
    await wait('detailMode().ariaExpanded === "false"')
    await away()
    await js(volume + '.focus()')
    keyboard('Enter')
    await wait('document.activeElement.getAttribute("role") === "slider"')
    keyboard('Home')
    await wait('document.activeElement.ariaValueNow === "0"')
    keyboard('Right')
    await wait('document.activeElement.ariaValueNow === "1"')
    keyboard('Escape')
    await wait(volume + '.ariaExpanded === "false" && document.activeElement === ' + volume)
    await js(more + '.focus()')
    keyboard('Enter')
    await wait(more + '.ariaExpanded === "true" && ' + tools + '.contains(document.activeElement)')
    await delay(220)
    await capture(wc, 'detail-more')
    win.setContentSize(828, 540)
    await wait(`innerWidth === 828 && ${tools}.getBoundingClientRect().right <= innerWidth`)
    assert.ok((await rect(tools)).bottom < (await rect(more)).top)
    win.setContentSize(1280, 754)
    await wait(`innerWidth === 1280 && ${tools}.getBoundingClientRect().right > 1200`)
    assert.equal(await js('document.getElementById("player__playback_preserves_pitch").offsetWidth'), 0)
    const labels = ['0.5', '0.75', '1.0', '1.25', '1.5', '1.75', '2.0']
    assert.deepEqual(await js(`[...${ticks}].map(b => b.textContent.trim())`), labels)
    const slider = await rect(rate)
    const activeRate = presets + '.querySelector("button[aria-pressed=true]")'
    // 16px 根字号下滑块直径为 12px，刻度应与实际行程对齐。
    const rateX = value => slider.left + 6 + (slider.width - 12) * (value - 0.5) / 1.5
    for (const [index, label] of labels.entries()) {
      const tick = await rect(`${ticks}[${index}]`)
      const x = tick.x + tick.width / 2
      const y = tick.y + tick.height / 2
      assert.ok(Math.abs(x - rateX(Number(label))) < 1)
      await move(x, y)
      await mouse('mousePressed', x, y, 1)
      await mouse('mouseReleased', x, y)
      await wait(`${rate}.valueAsNumber === ${Number(label) * 100} && ${activeRate} === ${ticks}[${index}]`)
      if (label === '1.25') {
        await delay(550)
        assert.equal(await js('visibleTip()'), '')
        await away()
        await capture(wc, 'detail-rate-clicked')
      }
    }
    await away()
    await js(ticks + '[3].focus()')
    keyboard('Enter')
    await wait(footer + '.innerText.includes("1.25×") && lxData.appSetting["player.playbackRate"] === 1.25')
    await capture(wc, 'detail-rate-preset')
    // 从预设拖到非刻度位置，不能自动吸附或保留原选中状态。
    const trackY = slider.top + slider.height / 2
    await mouse('mousePressed', rateX(1.25), trackY, 1)
    await move(rateX(1.23), trackY, true)
    await mouse('mouseReleased', rateX(1.23), trackY)
    await wait(`${rate}.value === "123" && !${activeRate} && ${footer}.innerText.includes("1.23×")`)
    await js(rate + '.focus()')
    keyboard('Left')
    await wait(rate + '.value === "122"')
    await js('findText(i18n.t("player__playback_rate_reset_btn")).click()')
    await wait(activeRate + ' === ' + ticks + '[2]')
    keyboard('Right')
    await wait(footer + '.innerText.includes("1.01×")')
    await js('findText(i18n.t("player__playback_rate_reset_btn")).click()')
    await wait('document.getElementById("detail-rate").value === "100" && !' + footer + '.innerText.includes("1.01×")')
    keyboard('Escape')
    await wait(more + '.ariaExpanded === "false" && document.activeElement === ' + more)
    // 第一次 Esc 仅关菜单，第二次收起详情，焦点回到打开它的封面。
    keyboard('Escape')
    await closed()
    assert.deepEqual(await js('detailSlides'), ['slideInUp', 'slideOutDown'])
    await openDetail()
    await js(more + '.click()')
    await wait(tools + '.contains(document.activeElement)')
    keyboard('Enter')
    await wait('document.querySelector(".lyricSelectContent") && ' + more + '.ariaExpanded === "false"')
    await js(more + '.click()')
    await wait(tools + '.contains(document.activeElement)')
    keyboard('Enter')
    await wait('!document.querySelector(".lyricSelectContent")')
    await js(more + '.click()')
    await wait(tools + '.contains(document.activeElement)')
    const spectrum = `[...${tools}.querySelectorAll('button[aria-pressed]')].find(b => b.textContent.includes(i18n.t('audio_visualization')))`
    // 兼容旧环境：不支持 AudioContext.setSinkId 时，非默认输出设备仍触发确认并可用 Esc 取消。
    await js(`window.__origSetSinkId = AudioContext.prototype.setSinkId; delete AudioContext.prototype.setSinkId; lxData.appSetting['player.mediaDeviceId'] = 'test-device'; ${spectrum}.click(); lxData.appSetting['player.mediaDeviceId'] = 'default'`)
    await wait('document.querySelector("[data-lx-modal] footer")')
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]") && !lxData.appSetting["player.audioVisualization"]')
    await js('if (window.__origSetSinkId) AudioContext.prototype.setSinkId = window.__origSetSinkId; delete window.__origSetSinkId; true')
    await js(more + '.click()')
    await wait(tools + '.contains(document.activeElement)')
    await js(spectrum + '.click()')
    await wait(more + '.ariaExpanded === "false" && lxData.appSetting["player.audioVisualization"]')
    await js(more + '.click()')
    await wait(tools + '.contains(document.activeElement) && ' + spectrum + '.ariaPressed === "true"')
    await delay(220)
    await capture(wc, 'detail-spectrum')
    await js(tools + '.querySelector("button[aria-haspopup=dialog]").click()')
    await wait('document.querySelector("[data-lx-modal] .player__sound_effect_title") && ' + more + '.ariaExpanded === "false"')
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]")')
    await js(footer + '.querySelector("[data-queue-trigger]").click()')
    await wait('queue() && document.activeElement === queueClose()')
    assert.ok((await rect('queue()')).bottom < r.top)
    // 即使焦点在队列内，Esc 也应先关详情栏的悬浮菜单和弹窗。
    await move(volumeRect.x + volumeRect.width / 2, volumeRect.y + volumeRect.height / 2)
    await wait(volume + '.ariaExpanded === "true"')
    keyboard('Escape')
    await wait(volume + '.ariaExpanded === "false" && queue()')
    await away()
    await js(button('list__collect') + '.click()')
    await wait('document.querySelector("[data-lx-modal] header button")')
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]") && queue()')
    keyboard('Escape')
    await wait('!queue() && ' + footer + '.contains(document.activeElement)')
    await js('rightClick(document.querySelector(".lyric"))')
    await wait('document.querySelector("#root > [aria-hidden=false]")')
    keyboard('Escape')
    await wait('!document.querySelector("#root > [aria-hidden=false]")')
    await js(button('comment__show') + '.click()')
    await wait(button('comment__show') + '.ariaPressed === "true"')
    keyboard('Escape')
    await wait(button('comment__show') + '.ariaPressed === "false"')
    await js(button('list__collect') + '.click()')
    await wait('document.querySelector("[data-lx-modal] header button")')
    keyboard('Escape')
    await wait('!document.querySelector("[data-lx-modal]")')

    const clickExit = async(target, shot) => {
      const r = await rect(target)
      const x = r.left + r.width / 2
      const y = r.top + r.height / 2
      await move(x, y)
      await delay(600)
      assert.equal(await js('visibleTip()'), '')
      await capture(wc, shot)
      await clickPoint(x, y)
      await closed()
    }
    for (const side of ['right', 'left']) {
      await js(`lxData.appSetting["common.controlBtnPosition"] = "${side}"`)
      await delay(150)
      await clickExit(topExit, 'detail-exit-' + side)
      const c = await rect(cover)
      await clickPoint(c.left + c.width / 2, c.top + c.height / 2)
      await wait(footer + ' && getComputedStyle(' + footer + ').opacity === "1"')
      await clickExit(bottomExit, 'detail-exit-bottom-' + side)
      await openDetail()
    }
    await js(`rightClick(${topExit}.closest("header")); rightClick(${topExit}.closest("header"))`)
    await closed()

    // 用和主进程相同的通知模拟全屏及标题栏占位，避免测试抢占用户桌面。
    wc.send('winMain_fullscreen_changed', { fullscreen: true, topInset: 28 })
    await wait('document.documentElement.classList.contains("fullscreen")')
    await js('detailSlides.length = 0')
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    keyboard('Enter')
    await wait(footer)
    await wait('document.activeElement === ' + topExit)
    assert.equal(await js('getComputedStyle(' + topExit + '.closest("header")).webkitAppRegion'), 'no-drag')
    if (process.platform === 'darwin') assert.ok((await rect(topExit)).top >= 28)
    await wait('getComputedStyle(' + footer + ').opacity === "1"')
    await capture(wc, 'detail-fullscreen')
    await js(`${topExit}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true }))`)
    assert.equal(await js('document.querySelector("#right").inert'), true)
    keyboard('Escape')
    await closed()
    assert.deepEqual(await js('detailSlides'), [])
    assert.ok(await js('document.documentElement.classList.contains("fullscreen")'))
    wc.send('winMain_fullscreen_changed', { fullscreen: false, topInset: 0 })
    await wait('!document.documentElement.classList.contains("fullscreen")')
    await wc.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
    console.log('PASS detail exits, focus, popup priority, original page and playback')
    console.log('PASS detail controls, preview, volume, options, resize and queue')
  } finally {
    wc.debugger.detach()
  }
}

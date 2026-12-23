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
  await playDownload(false)
  await js('clickKey("player__pause")')
  await wait('navigator.mediaSession.playbackState === "paused"')
  await js('window.seeks = []; app_event.on("setProgress", t => seeks.push(t)); true')

  wc.debugger.attach()
  const mouse = (type, x, y, buttons = 0) => wc.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x: Math.round(x), y: Math.round(y), buttons,
    button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1,
  })
  const move = (x, y, down) => mouse('mouseMoved', x, y, down ? 1 : 0)
  const away = () => move(20, 30)
  const rect = el => js(el + '.getBoundingClientRect().toJSON()')
  try {
    for (const style of ['full', 'middle', 'mini']) {
      await away()
      if (style === 'middle') {
        const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
        await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); lxData.appSetting["common.fontSize"] = 19')
        const win = require('electron').BrowserWindow.fromWebContents(wc)
        win.setResizable(true)
        win.setContentSize(828, 540)
        await wait('innerWidth === 828 && innerHeight === 540')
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
      const controls = await rect(`document.querySelector('#player button[aria-label="' + i18n.t('player__play') + '"]')`)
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

    await js(mini + '.focus()')
    keyboard('Enter')
    await wait(mini + '.ariaExpanded === "true"')
    assert.equal(await preview(), undefined)
    keyboard('Escape')
    await wait(mini + '.ariaExpanded === "false"')

    // 详情页共用进度条，保持原有点击跳转，不叠加底栏预览。
    await js('clickKey("player__pic_tip"); seeks.length = 0')
    const detail = 'document.querySelector("[data-detail-controls] [data-seek-bar]")'
    await wait(detail)
    const r = await rect(detail)
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    await move(x, y)
    await delay(300)
    assert.equal(await preview(), undefined)
    await mouse('mousePressed', x, y, 1)
    await mouse('mouseReleased', x, y)
    assert.deepEqual(await js('seeks.map(Math.floor)'), [22])
  } finally {
    wc.debugger.detach()
  }
}

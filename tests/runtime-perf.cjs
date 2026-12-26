// 复用 library-view 的隔离启动、离线网络和快捷键。导入与测量分进程，避免把导入峰值算作后台内存。
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { statistics } = require('./library-perf.cjs')

async function seed(js, dir) {
  const wav = Buffer.alloc(44 + 16000 * 120)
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
  for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.sin(i * 0.1) * 300, i)
  const files = ['a.wav', 'b.wav'].map(name => path.join(dir, name))
  for (const file of files) fs.writeFileSync(file, wav)
  await js(`
    const files = ${JSON.stringify(files)}
    const long = ${process.argv.includes('--long')}
    require('electron').ipcRenderer.invoke('player_list_music_add', {
      id: 'default', addMusicLocationType: 'bottom',
      musicInfos: Array.from({ length: 50000 }, (_, i) => ({
        name: '曲目 ' + i + (long ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''),
        singer: '歌手 ' + i % 100, interval: '02:00',
        ...(i < 2 ? {
          source: 'local', id: files[i], meta: { filePath: files[i], songId: files[i], ext: 'wav', albumName: '测试' },
        } : {
          source: 'wy', id: 'wy_' + i,
          meta: { songId: i, albumName: long ? '来自北方的风与一场漫长的夏日旅行' : '专辑 ' + i % 70, qualitys: [], _qualitys: {} },
        }),
      })),
    })
  `)
}

// 在页面同一时钟内计时。Media Session 另有静音音频，不能统计任意 playing 事件。
function setup() {
  window.timeTrack = (name, click) => new Promise(resolve => {
    const started = event => {
      if (event.musicInfo.name !== name) return
      window.app_event.off('playbackStarted', started)
      resolve(performance.now() - start)
    }
    window.app_event.on('playbackStarted', started)
    const start = performance.now()
    click()
  })
  window.timeSearch = word => new Promise(resolve => {
    const input = document.querySelector('input.ignore-esc')
    const observer = new MutationObserver(() => {
      if (![...document.querySelectorAll('#view h3')].some(e => e.textContent.includes(word) && e.offsetHeight)) return
      observer.disconnect()
      resolve(performance.now() - start)
    })
    observer.observe(document.querySelector('#view'), { childList: true, subtree: true, characterData: true })
    input.value = word
    const start = performance.now()
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  window.playerButton = key => document.querySelector('#player [aria-label="' + i18n.t('player__' + key) + '"]')
}

module.exports = async({ wc, js, wait, key, mod, dir }) => {
  if (process.argv.at(-1) === 'seed') return seed(js, dir)
  const win = wc.getOwnerBrowserWindow()
  const memory = async label => {
    const main = await process.getProcessMemoryInfo()
    const renderer = await js('require("node:process").getProcessMemoryInfo()')
    const processes = app.getAppMetrics().map(({ pid, type, name, memory }) =>
      ({ pid, type: name ?? type, rssMiB: memory.workingSetSize / 1024 }))
    console.log(JSON.stringify({ label, mainPrivateMiB: main.private / 1024, rendererPrivateMiB: renderer.private / 1024, processes }))
  }
  win.showInactive()
  await js('(' + setup.toString() + ')()')
  await delay(500)
  await memory('idle')
  await js('document.querySelector("#my-list [aria-label=试听列表]").click()')
  await wait('document.querySelector("#my-list .list-item")?.innerText.includes("曲目 0")')
  const timed = async code => {
    let timer
    try {
      return await Promise.race([js(code), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('等待性能样本超时 ' + code)), 10000)
      })])
    } finally {
      clearTimeout(timer)
    }
  }
  const title = i => JSON.stringify('曲目 ' + i + (process.argv.includes('--long') ? ' (Acoustic Session 2025 · 海边的夏夜与清晨)' : ''))
  const firstMs = await timed(`timeTrack(${title(0)}, () => document.querySelector('#my-list .num button').click())`)
  await delay(180)
  const nextMs = await timed(`timeTrack(${title(1)}, () => playerButton('next').click())`)
  await delay(500)
  assert.ok(await js('navigator.mediaSession.playbackState === "playing"'))
  await js("playerButton('pause').click()")
  const result = { firstMs, nextMs }
  if (!process.argv.includes('--no-search')) {
    key('F', mod)
    await wait('document.activeElement.matches("input.ignore-esc")')
    // 从打开搜索框到输入，模拟一次输入准备时间。
    await delay(180)
    result.coldMs = await timed('timeSearch("曲目 4567")')
    const samples = []
    for (let i = 0; i < 20; i++) samples.push(await timed(`timeSearch("曲目 ${4568 + i}")`))
    result.changed = statistics(samples)
    await js('document.querySelector("input.ignore-esc").parentElement.querySelector("button").click()')
  }
  console.log(JSON.stringify(result))
  await js('document.querySelector("#my-list [aria-label=我的收藏]").click()')
  await wait('!document.querySelector("#my-list .list-item")')
  wc.debugger.detach()
  wc.setBackgroundThrottling(true)
  win.hide()
  assert.equal(win.isVisible(), false)
  const start = Date.now()
  for (const seconds of process.argv.includes('--full') ? [5, 60, 150] : [5]) {
    await delay(Math.max(0, start + seconds * 1000 - Date.now()))
    await memory('hidden-' + seconds)
  }
}

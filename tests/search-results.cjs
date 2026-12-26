// 随 search-navigation.electron.cjs 在隔离的 Electron 进程中运行。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

// 按平台原生响应进入各自的搜索解析、去重和分组路径。
function response(url) {
  if (window.failRefresh) return false
  const host = url.hostname
  const name = '白日梦醒'
  const album = '白日梦醒'
  const singer = '善宇'
  if (host === 'search.kuwo.cn') {
    const track = (id, title, artist, release, levels, duration = 211) => ({
      MUSICRID: 'MUSIC_' + id, SONGNAME: title, ARTIST: artist, ALBUM: release, DURATION: duration,
      N_MINFO: levels.map(n => 'level:normal,bitrate:' + n + ',format:' + (n > 320 ? 'flac' : 'mp3') + ',size:4M').join(';'),
    })
    const list = [
      track(1, name, singer, album, [128, 320, 2000, 4000]),
      track(2, window.pauseLookup ? '限流测试曲' : name, '尼奥', album, [128], 129),
      track(3, name, '周大初', '风吹过的夏天', [128, 320], 197),
      track(4, name + ' (Acoustic Session 2025 · 海边的夏夜与清晨)', '余韵、夏天和他的朋友们', '来自北方的风与一场漫长的夏日旅行', [128, 320, 2000], 245),
      track(5, name + ' (伴奏)', singer, album, [128, 320]),
      ...Array.from({ length: 24 }, (_, i) => track(6 + i, ['日落之前', '梦醒时分', '白日梦', '凌晨三点', '明天见', '海岸线'][i % 6] + (i > 5 ? ' ' + i : ''), ['小满', '周大初', '远山乐队', '林一', '沐风', '南音'][i % 6], ['遥远的星', '遇见', '好天气'][i % 3], i % 3 ? [128, 320] : [128, 320, 2000], 150 + i * 7)),
    ]
    return { TOTAL: '60', abslist: list }
  }
  if (host === 'songsearch.kugou.com') {
    const track = (id, title, artist, release, tag) => ({
      Audioid: id, OriSongName: title, Singers: [{ name: artist }], AlbumName: release, Grp: [], Duration: 211,
      FileHash: tag.repeat(32), FileSize: 3600000, HQFileSize: window.standardOnly ? 0 : 9000000, SQFileSize: 0, ResFileSize: 0,
    })
    return { error_code: 0, data: { total: 60, lists: [
      track(31, name, singer, album, '1'), track(32, name, '远山乐队', '北风', '2'), track(33, name, '远山乐队', '北风 (实体CD版)', '2'),
    ] } }
  }
  if (host === 'jadeite.migu.cn') return { code: '000000' }
  if (host === 'u.y.qq.com') {
    const track = { mid: 'tx1', title: name, singer: [{ name: singer }], album: { name: album }, interval: 211,
      file: { media_mid: 'test', size_128mp3: 1, size_320mp3: 0, size_flac: 0, size_hires: 0 } }
    return { code: 0, req: { code: 0, data: { body: { song: { list: [track] } }, meta: { sum: 60 } } } }
  }
  if (host.endsWith('163.com')) {
    if (window.pauseLookup) return { code: 405, message: '操作频繁，请稍候再试' }
    if (window.failLookup) return { code: 500 }
    const track = (id, artist, release, duration, hires) => ({
      id, name, dt: duration * 1000, ar: [{ name: artist }], al: { name: release },
      privilege: window.standardOnly ? { id, maxbr: 128000 } : { id, maxbr: 999000, maxBrLevel: hires ? 'hires' : 'lossless' },
    })
    const songs = [track(101, singer, album, 211, true), track(102, '周大初', '风吹过的夏天', 197)]
    if (window.browseReleases) {
      for (const [id, title] of [[103, '北风'], [104, '北风 (实体CD版)']]) {
        songs.push({ ...track(id, '远山乐队', title, 211), privilege: { id, maxbr: 0 } })
      }
    }
    return { code: 200, result: { songs }, data: { totalCount: 60, resources: songs.map(simpleSongData => ({ baseInfo: { simpleSongData } })) } }
  }
}

exports.setup = dir => {
  const heard = []
  const downloads = []
  const writes = []
  let likes = ['101']
  let failSync
  let failPlay
  const account = { ready: true, nickname: '试听账号', revision: 1, persistent: false }
  const file = path.join(dir, 'preview.wav')
  const fallbackKey = '31_' + '1'.repeat(32) + '_128k'
  const primaryKey = 'kw_1_128k'
  const standardRequests = []
  const cacheKeys = new Map()
  const preview = key => {
    const url = pathToFileURL(file)
    url.searchParams.set('track', key)
    return url.href
  }
  const wav = Buffer.alloc(44 + 8000 * 2 * 60)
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
  fs.writeFileSync(file, wav)
  const settings = {
    'common.sourceNameType': 'real', 'common.apiSource': 'user_api_fixture',
    'player.playQuality': 'flac', 'download.enable': true, 'download.maxDownloadNum': 0,
    'download.savePath': dir, 'list.actionButtonsVisible': false, 'list.addMusicLocationType': 'bottom',
  }
  const api = (...qualitys) => ({ type: 'music', actions: ['musicUrl'], qualitys })
  const fixtureSources = { kw: api('128k', '320k', 'flac'), wy: api('128k', '320k', 'flac', 'flac24bit'), kg: api('128k', '320k') }
  function handle(name, data, wc) {
    if (name === 'winMain_get_data' && data === 'viewPrevState') return { url: '/search', query: { text: '白日梦醒', type: 'music', source: 'all', page: '1' } }
    if (name === 'winMain_set_user_api') {
      wc.send('winMain_user_api_status', { status: true, apiInfo: { id: data, sources: fixtureSources } })
      return null
    }
    if (name === 'winMain_netease') {
      if (data.op === 'likes') return failSync ? { account, error: failSync } : { account, likedIds: likes }
      if (data.op === 'setLike') {
        writes.push([data.id, data.like])
        likes = data.like ? [...likes, data.id] : likes.filter(id => id !== data.id)
      }
      return { account }
    }
    if (name === 'winMain_get_music_url') {
      heard.push(data)
      // 两个平台的标准档走隔离数据库，保留实际的缓存读写。
      if (data === primaryKey || data === fallbackKey) return
      return data === failPlay ? '' : preview(data)
    }
    if (name === 'winMain_get_music_url_cache') {
      const key = `${data.musicId}_${data.quality}`
      cacheKeys.set(key, data)
      heard.push(key)
      // 两个平台的标准档走隔离数据库，保留实际的缓存读写。
      if (key === primaryKey || key === fallbackKey) return
      if (key === failPlay) return null
      const now = Date.now()
      return {
        ...data,
        url: preview(key),
        requestSeq: 1,
        resolvedAt: now,
        lastUsedAt: now,
        expiresAt: null,
      }
    }
    if (name === 'winMain_request_user_api') {
      const { action, source, info } = data.data
      if (action === 'musicUrl' && info.type === '128k' && ['kw', 'kg'].includes(source)) {
        standardRequests.push(source)
        return { data: { url: preview(source === 'kw' ? primaryKey : fallbackKey) } }
      }
      throw new Error('offline fixture')
    }
    if (name === 'winMain_get_palyer_lyric') return { lyric: '[00:00.00]试听', tlyric: '', rlyric: '', lxlyric: '' }
    if (name === 'winMain_download_list_add') downloads.push(...data.list.map(item => [item.metadata.musicInfo.id, item.metadata.quality]))
  }
  async function run({ win, wc, js, wait, click, hover, key, capture }) {
    await wait('text().includes("善宇") && document.querySelector("[data-source-index]")')
    await js(`
      window.rows = () => [...document.querySelectorAll('#view .list-item')]
      window.songAt = index => rows().find(row => Number(row.querySelector(".num").textContent.trim()) === index + 1)
      window.byArtist = artist => rows().find(row => row.children[2].textContent === artist)
      window.mainRow = () => byArtist('善宇')
      window.trigger = (row = mainRow()) => row?.querySelector('[data-source-index]')
      window.heart = (row = mainRow()) => row?.querySelector('[data-netease-like]')
      window.heartTips = () => rows().filter(row => heart(row)?.querySelector('[role=tooltip]')?.offsetWidth)
      window.panel = () => document.querySelector('#view section[id^="search-releases-"]')
      window.sourceRow = name => [...panel().querySelectorAll('tr')].find(tr => tr.querySelector('th').textContent.includes(name))
      window.button = (el, label) => [...el.querySelectorAll('button')].find(btn => btn.innerText.trim() === label)
      window.hq = () => sourceRow('酷我').querySelectorAll('td')[1].querySelector('button')
      window.blurRow = () => { document.activeElement.blur() }
      true
    `)
    assert.equal(await js('trigger().textContent.trim()'), '4 源')
    assert.equal(await js('trigger(byArtist("尼奥"))'), null)
    assert.equal(await js('trigger(rows()[4]).textContent.trim()'), '音质')
    assert.equal(await js('trigger(rows()[3]).textContent.trim()'), '发行版本')
    assert.equal(await js('mainRow().children[1].lastElementChild.textContent'), 'Hi-Res')
    win.setResizable(true)
    await wait('heart()?.ariaPressed === "true"')
    await require('./song-table.cjs')({ js, wait, key, capture, wc }, 'search')
    // 在同一结果集上调整窗口和字号，确保虚拟行、展开区与表头使用同一套尺寸。
    for (const [width, height, font, row, mode] of [
      [828, 540, 19, 48, 'middle'], [1700, 1070, 14, 42, 'full'], [1114, 718, 16, 44, 'mini'],
    ]) {
      win.setContentSize(width, height)
      await js(`lxData.appSetting['common.fontSize'] = ${font}; lxData.appSetting['common.playBarProgressStyle'] = '${mode}'`)
      await wait(`innerWidth === ${width} && innerHeight === ${height} && mainRow()?.offsetHeight === ${row}`)
      await wait(`Math.abs(rows()[1].getBoundingClientRect().top - mainRow().getBoundingClientRect().top - ${row}) < 1`)
      assert.ok(await js(`[...document.querySelectorAll('#view .thead > span')].every((cell, i) =>
        Math.abs(cell.getBoundingClientRect().left - mainRow().children[i].getBoundingClientRect().left) < 1)`))
      assert.ok(await js(`['#toolbar', '#player', '#view .thead'].every(selector => {
        const el = document.querySelector(selector)
        return el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
      }) && mainRow().scrollWidth <= mainRow().clientWidth`))
      assert.ok(await js(`(() => {
        const player = document.querySelector('#player')
        const rect = player.getBoundingClientRect()
        const controls = [...player.querySelectorAll('button')].filter(btn => btn.offsetWidth)
        const play = controls.find(btn => btn.ariaLabel === i18n.t('player__play') || btn.ariaLabel === i18n.t('player__pause'))
        const toggle = play.getBoundingClientRect()
        const radius = getComputedStyle(play).borderRadius
        return player.dataset.progress === '${mode}' && Math.abs(toggle.height - ${height < 640 ? 40 : 48} * ${font} / 16) < 1 &&
          Math.abs(toggle.width - toggle.height * 7 / 4) < 1 && radius.endsWith('px') && parseFloat(radius) >= toggle.height / 2 &&
          Math.abs(toggle.left + toggle.width / 2 - rect.left - rect.width / 2) < 1 &&
          controls.every(btn => {
            const b = btn.getBoundingClientRect()
            return b.left >= rect.left && b.right <= rect.right && b.top >= rect.top && b.bottom <= rect.bottom
          })
      })()`))
      if (mode === 'mini') {
        const mini = 'document.querySelector("#player [role=button][aria-expanded]")'
        await hover(mini)
        await wait(mini + '.ariaExpanded === "true"')
        await delay(200)
        assert.ok(await js(`['player__prev', 'player__play', 'player__next'].every(key => {
          const btn = [...document.querySelectorAll('#player button')].find(el => el.ariaLabel === i18n.t(key))
          const rect = btn.getBoundingClientRect()
          return btn.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        })`))
        await hover('queryHeading()')
        await wait(mini + '.ariaExpanded === "false"')
      }
      await capture(wc, 'layout-' + width + '-' + font)
    }
    for (const [size, width, height] of [['default', 1114, 718], ['minimum', 828, 540]]) {
      win.setContentSize(width, height)
      await wait('innerWidth === ' + width)
      await wait('!!mainRow().querySelector("[aria-label=下载]") === ' + (size === 'default'))
      await js('blurRow()')
      await hover('queryHeading()')
      const positions = 'Array.from([mainRow().querySelector(".name > .name"), heart(), trigger()], el => el.getBoundingClientRect().x)'
      const idle = await js(positions)
      await wait('getComputedStyle(mainRow().querySelector("[aria-label=加入歌单]").parentElement).opacity === "0"')
      await capture(wc, size + '-default')
      await hover('mainRow().children[1]')
      await wait('mainRow().querySelector(".num svg").getBoundingClientRect().width > 0')
      if (size === 'default') {
        for (const name of ['取消网易云红心', '加入歌单', '下载', '歌曲操作']) {
          const action = 'mainRow().querySelector("[aria-label=' + name + ']")'
          await hover(action)
          await wait(action + '.matches(":hover")')
          await delay(550)
          assert.equal(await js('visibleTip()'), '', name)
          assert.equal(await js(action + '.closest("[title]")'), null, name)
        }
      }
      await capture(wc, size + '-hover')
      assert.deepEqual(await js(positions), idle)
      await click('trigger()')
      await wait('panel()')
      await capture(wc, size + '-expanded')
      assert.ok(await js('panel().innerText.includes("当前优先使用网易音乐 · 无损")'))
      assert.deepEqual(await js('[...sourceRow("企鹅").querySelectorAll("button")].map(btn => btn.innerText)'), ['仅浏览'])
      assert.equal(await js('sourceRow("酷我").querySelectorAll("td")[3].childElementCount'), 0)
      assert.ok(await js('Math.abs(rows()[1].getBoundingClientRect().top - panel().getBoundingClientRect().bottom) < 1'))
      assert.equal(await js('panel().scrollWidth <= panel().clientWidth'), true)
      await click('hq()')
      await wait('hq().ariaPressed === "true"')
      await click('trigger()')
      await wait('!panel()')
      await hover('queryHeading()')
      await js('blurRow()')
      await capture(wc, size + '-selected')
      assert.equal(await js('trigger().textContent.trim()'), '酷我 · 高品')
      assert.equal(await js('mainRow().children[1].lastElementChild.textContent'), '最高 · Hi-Res')
      assert.equal(await js('lxData.appSetting["player.playQuality"]'), 'flac')
      await click('trigger()')
      await wait('panel()')
      await click('panel().querySelector("button")')
      await wait('panel().querySelector("button").ariaPressed === "true"')
      await click('trigger()')
      await wait('!panel()')
    }

    // 直接移到相邻按钮中心并点击，不让 hover() 的命中等待掩盖提示层拦截。
    const directClick = async expr => {
      const point = await js(`(() => {
        const rect = (${expr}).getBoundingClientRect()
        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
      })()`)
      wc.sendInputEvent({ type: 'mouseMove', ...point })
      const hit = await js(`(${expr}).contains(document.elementFromPoint(${point.x}, ${point.y}))`)
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
      return hit
    }
    // 悬停与键盘焦点可以落在不同行，提示只跟随最近一次操作。
    await wait('heart(songAt(4))?.ariaLabel.includes("未找到") && heart(songAt(1))?.ariaLabel.includes("未找到")')
    await click('heart(songAt(4))')
    await wait('document.activeElement === heart(songAt(4)) && heartTips().includes(songAt(4))')
    await hover('heart(songAt(1))')
    await wait('heartTips().includes(songAt(1))')
    assert.equal(await js('heartTips().length'), 1)
    assert.ok(await js('document.activeElement === heart(songAt(4))'))
    key('Escape')
    await wait('!heartTips().length')
    key('Tab')
    await wait('document.activeElement !== heart(songAt(4))')
    key('Tab', ['shift'])
    await wait('document.activeElement === heart(songAt(4)) && heartTips().includes(songAt(4))')
    assert.equal(await js('heartTips().length'), 1)
    await hover('queryHeading()')
    await wait('queryHeading().matches(":hover")')
    await hover('heart(songAt(1))')
    await wait('heartTips().includes(songAt(1))')
    assert.equal(await js('heartTips().length'), 1)
    await capture(wc, 'heart-hover-with-focus')
    key('Enter')
    await wait('heartTips().length === 1 && heartTips()[0] === songAt(4)')
    key('Escape')
    await wait('!heartTips().length && document.activeElement === heart(songAt(4))')
    key('Space')
    await wait('heartTips().length === 1 && heartTips()[0] === songAt(4)')
    assert.deepEqual(writes, [])
    await capture(wc, 'heart-feedback')
    console.log('PASS single heart hint across pointer and keyboard input')
    assert.ok(await js('heart(songAt(4)).querySelector("[role=tooltip]").getBoundingClientRect().right <= trigger(songAt(4)).getBoundingClientRect().left'))
    assert.ok(await directClick('trigger(songAt(4))'))
    await wait('panel()?.id === "search-releases-4"')
    await click('trigger(songAt(4))')
    await wait('!panel()')
    await js('songs().scrollTop = 0')
    await click('trigger()')
    await wait('panel()')
    const wyHigh = 'sourceRow("网易").querySelectorAll("td")[1].querySelector("button")'
    await hover('hq()')
    await wait('hq().querySelector("[role=tooltip]").offsetWidth > 0')
    await capture(wc, 'quality-feedback')
    assert.ok(await js('hq().querySelector("[role=tooltip]").getBoundingClientRect().top >= ' + wyHigh + '.getBoundingClientRect().bottom'))
    assert.ok(await directClick(wyHigh))
    await wait(wyHigh + '.ariaPressed === "true"')
    assert.ok(await js('panel().querySelector("[role=status]").textContent.includes("网易音乐 · 高品")'))
    await click('panel().querySelector("button")')
    await click('trigger()')
    await wait('!panel()')
    assert.deepEqual(writes, [])
    console.log('PASS direct pointer transitions from heart and quality hints')

    assert.deepEqual(heard, [])
    await js('trigger().focus()')
    key('Space')
    await wait('panel()')
    await js('hq().focus()')
    await wait('hq().querySelector("[role=tooltip]").offsetWidth > 0')
    assert.equal(await js('hq().querySelector("[role=tooltip]").textContent'), 'MP3 · 320 kbps')
    assert.ok(await directClick(wyHigh))
    await wait(wyHigh + '.ariaPressed === "true"')
    await js('hq().focus()')
    key('Enter')
    await wait('hq().ariaPressed === "true"')
    key('Escape')
    await wait('!panel() && document.activeElement === trigger()')
    assert.deepEqual(heard, [])
    key('Tab')
    await wait('document.activeElement === heart()')
    await js('mainRow().querySelector("[aria-label=歌曲操作]").focus()')
    key('Enter')
    await wait('document.activeElement.ariaLabel === "稍后播放" && document.activeElement.tagName === "LI"')
    assert.ok(await js('menuLabels().includes("下载") && !mainRow().querySelector("[aria-label=下载]")'), '窄窗口下载移入更多菜单')
    key('Down')
    await wait('document.activeElement.ariaLabel?.includes("心动模式")')
    key('Escape')
    await wait('document.activeElement.ariaLabel === "歌曲操作"')
    console.log('PASS keyboard, menu and focus')

    await click('mainRow().querySelector("[aria-label=加入歌单]")')
    await wait('document.querySelector("[data-lx-modal] h2")?.textContent.includes("白日梦醒")')
    await click('document.querySelector("[data-lx-modal] header button")')
    await wait('!document.querySelector("[data-lx-modal]")')
    assert.deepEqual(writes, [])
    await click('heart()')
    await wait('heart().ariaPressed === "false"')
    await js('mainRow().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 260, clientY: 160 }))')
    // 菜单放大期间按钮中心仍在移动，等过渡结束后再用真实指针点击。
    await wait('rowMenu()?.querySelector("[aria-label=点亮网易云红心]") && getComputedStyle(rowMenu()).opacity === "1"')
    await click('rowMenu().querySelector("[aria-label=点亮网易云红心]")')
    await wait('!rowMenu() && heart().ariaPressed === "true"')
    await hover('heart(rows()[1])')
    await wait('heart(rows()[1]).querySelector("[role=tooltip]")?.offsetWidth > 0 && heart(rows()[1]).ariaLabel.includes("未找到")')
    await click('heart(rows()[1])')
    assert.equal(await js('heart(rows()[1]).ariaDisabled'), 'true')
    await capture(wc, 'unmatched')
    assert.deepEqual(writes, [['101', false], ['101', true]])
    await hover('queryHeading()')
    await wait('!heartTips().length && document.activeElement === heart(rows()[1])')
    await js('window.dispatchEvent(new Event("offline")); heart().focus()')
    await wait('heart().ariaDisabled === "true" && heart().ariaLabel.includes("上次同步") && heart().ariaPressed === "true"')
    await capture(wc, 'offline')
    for (const error of ['network', 'business']) {
      failSync = error
      await js('window.dispatchEvent(new Event("online"))')
      await wait('heart().ariaLabel.includes("' + (error === 'network' ? '网络异常' : '同步失败') + '")')
      assert.equal(await js('heart().ariaPressed'), 'true')
      failSync = null
      await click('heart()')
      await wait('heart().ariaLabel.includes("取消网易云红心")')
    }
    assert.equal(writes.length, 2)
    console.log('PASS likes, cache and sync retries')

    const playing = id => wait('lxData.playMusicInfo.musicInfo?.id === "' + id + '" && navigator.mediaSession.playbackState === "playing"').catch(async error => {
      console.error('Playback', heard, await js('[lxData.playMusicInfo.musicInfo?.id, navigator.mediaSession.playbackState]'))
      throw error
    })
    await click('mainRow().querySelector(".num button")')
    await playing('kw_1')
    assert.equal(await js('mainRow().ariaCurrent'), 'true')
    assert.equal(heard.at(-1), 'kw_1_320k')
    await click('trigger()')
    await wait('panel()')
    await click('button(sourceRow("网易"), "播放")')
    await playing('wy_101')
    assert.equal(await js('mainRow().ariaCurrent'), 'true')
    assert.equal(heard.at(-1), 'wy_101_flac')
    assert.equal(await js('hq().ariaPressed'), 'true')
    const download = async (source, quality) => {
      await click('button(sourceRow("' + source + '"), "下载")')
      await wait('document.querySelector("[data-lx-modal] main button")')
      await click('[...document.querySelectorAll("[data-lx-modal] main button")].find(btn => btn.textContent.includes("' + quality + '"))')
      await wait('!document.querySelector("[data-lx-modal]")')
    }
    await download('网易', '128K')
    assert.deepEqual(downloads, [['wy_101', '128k']])
    await click('trigger()')
    await wait('!panel()')
    failPlay = 'kw_1_320k'
    // 刷新自定义源版本以清理 L1 地址缓存，模拟主源失效后回退到备源。
    wc.send('winMain_user_api_status', { status: true, apiInfo: { id: 'user_api_fixture', sources: fixtureSources } })
    await delay(50)
    const before = heard.length
    await click('mainRow().children[1]')
    await click('mainRow().children[1]')
    await playing('kw_1')
    assert.deepEqual(heard.slice(before), ['kw_1_320k', 'wy_101_flac'])
    failPlay = null
    console.log('PASS manual play, source play, download task and fallback')

    await click('trigger(rows()[3])')
    await wait('panel()?.innerText.includes("实体CD版")')
    await click('button(sourceRow("实体CD版"), "播放")')
    const second = '33_' + '2'.repeat(32)
    await playing(second)
    assert.equal(heard.at(-1), second + '_320k')
    await download('实体CD版', '320K')
    assert.deepEqual(downloads.at(-1), [second, '320k'])
    await click('sourceRow("实体CD版").querySelector("button")')
    await wait('rows()[3].children[3].innerText.includes("实体CD版")')
    assert.ok(await js('rows()[3].children[3].innerText.includes("实体CD版")'))
    await click('trigger(rows()[4])')
    await wait('panel()?.id === "search-releases-4"')
    assert.equal(await js('document.querySelectorAll("#view section[id^=search-releases-]").length'), 1)
    assert.ok(await js('trigger(rows()[4]).getBoundingClientRect().top >= songs().getBoundingClientRect().top'))
    console.log('PASS multiple releases and switching rows')

    // 展开第 5 首后，范围选择和批量“稍后播放”仍只包含第 4 至第 6 首。
    await js('songs().scrollTop = 74')
    await delay(250)
    await wait('songAt(5) && getComputedStyle(songAt(5)).pointerEvents !== "none"')
    const modifierClick = async index => {
      const point = await hover('songAt(' + index + ').children[1]')
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift', modifiers: ['shift'] })
      for (const type of ['mouseDown', 'mouseUp']) {
        wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1, modifiers: ['shift'] })
      }
      await wait('songAt(' + index + ').classList.contains("active")')
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' })
    }
    await modifierClick(3)
    await modifierClick(5)
    await wait('rows().filter(row => row.classList.contains("active")).length === 3')
    assert.deepEqual(await js('rows().filter(row => row.classList.contains("active")).map(row => row.querySelector(".num").textContent.trim())'), ['4', '5', '6'])
    await click('panel().querySelector("td button")')
    assert.equal(await js('rows().filter(row => row.classList.contains("active")).length'), 3)
    await hover('songAt(4).children[1]')
    await click('songAt(4).querySelector("[aria-label=歌曲操作]")')
    await wait('document.querySelector("[role=toolbar][aria-hidden=false] li[aria-label^=稍后播放]")')
    assert.ok(await js('menuLabels().includes("稍后播放（3 首）") && menuLabels().includes("加入歌单（3 首）")'))
    await click('document.querySelector("[role=toolbar][aria-hidden=false] li[aria-label^=稍后播放]")')
    await wait('!rows().some(row => row.classList.contains("active"))')
    await js('songs().scrollTop = 400')
    await wait('!panel() && songAt(10)')
    await js('songs().scrollTop = 200')
    await wait('panel() && songAt(9)')
    await hover('songAt(9).querySelector(".name > .name")')
    await wait('visibleTip().includes("海边的夏夜与清晨")')
    await capture(wc, 'long-title')
    await js('songs().scrollTop = songs().scrollHeight')
    await wait('songAt(29) && !panel()')
    await click('trigger(songAt(29))')
    await wait('panel()?.id === "search-releases-29"')
    await wait('panel().getBoundingClientRect().bottom <= songs().getBoundingClientRect().bottom + 1')
    await capture(wc, 'last-row')
    await js('trigger(songAt(29)).focus()')
    await js('songs().scrollTop = 0')
    await wait('!panel() && mainRow()')
    assert.equal(await js('trigger().textContent.trim()'), '酷我 · 高品')
    await wait('document.activeElement === songs()')
    key('Escape')
    await wait('songAt(29) && !panel() && document.activeElement === trigger(songAt(29))')
    await click('trigger(songAt(29))')
    await wait('panel()?.id === "search-releases-29"')
    await js('songs().scrollTop = songs().scrollHeight')
    await modifierClick(29)
    await js('window.browseReleases = true')
    await click('songs().querySelector("[aria-label=下一页]")')
    await wait('query().get("page") === "2" && !panel() && songs().scrollTop === 0 && mainRow()')
    assert.equal(await js('trigger().textContent.trim()'), '4 源')
    await js('songs().scrollTop = songs().scrollHeight')
    await wait('songAt(29)')
    assert.equal(await js('songAt(29).classList.contains("active")'), false)
    await js('songs().scrollTop = 0')
    await wait('mainRow()')
    await click('trigger()')
    await wait('panel()')
    const expandedHeight = await js('panel().offsetHeight')
    await js('songs().scrollTop = 555')
    await wait('!mainRow()')
    await js('window.failRefresh = true')
    await click('refreshButton()')
    await wait('text().includes("刷新失败")')
    assert.equal(await js('songs().scrollTop'), 555)
    await js('window.failRefresh = false')
    // 展开行已经回收，改变密度或字号不能把视口拉回展开入口。
    await js('songs().scrollTop = ' + (expandedHeight + 10 * 40))
    const anchored = 'songAt(10) && !panel() && Math.abs(songAt(10).getBoundingClientRect().top - songs().getBoundingClientRect().top) < 1'
    await wait(anchored)
    win.setContentSize(1114, 718)
    await wait('songAt(10)?.offsetHeight === 44 && ' + anchored)
    await js('lxData.appSetting["common.fontSize"] = 19')
    await wait('songAt(10)?.offsetHeight === 53 && ' + anchored)
    await click('nav("/setting")')
    await wait('location.hash.startsWith("#/setting")')
    win.setContentSize(828, 540)
    await js('lxData.appSetting["common.fontSize"] = 16')
    await wait('innerWidth === 828 && getComputedStyle(document.documentElement).fontSize === "16px"')
    await click('backButton()')
    await wait('query().get("page") === "2" && songs()?.scrollTop === 400 && ' + anchored)
    console.log('PASS range selection, recycling, last row, pagination and return')

    await js('songs().scrollTop = 0')
    await wait('mainRow() && byArtist("远山乐队")')
    await click('trigger(byArtist("远山乐队"))')
    await wait('panel()?.querySelectorAll("tr").length === 4')
    await js(`
      window.browse = cd => [...panel().querySelectorAll("tr")].find(row =>
        row.innerText.includes("网易") && row.innerText.includes("实体CD版") === cd).querySelector("button")
      window.edition = () => byArtist("远山乐队")
      true
    `)
    const played = heard.length
    await click('browse(true)')
    await wait('browse(true).ariaPressed === "true" && edition().children[3].innerText.includes("实体CD版")')
    assert.equal(await js('edition().children[1].lastElementChild.textContent'), '最高 · 高品')
    await capture(wc, 'browse-releases')
    assert.equal(await js('!!edition().querySelector(".num button, [aria-label=下载]")'), false)
    await click('heart(edition())')
    await wait('heart(edition()).ariaPressed === "true"')
    await js('browse(false).focus()')
    key('Enter')
    await wait('browse(false).ariaPressed === "true" && edition().children[3].innerText === "北风" && heart(edition()).ariaPressed === "false"')
    await click('heart(edition())')
    await wait('heart(edition()).ariaPressed === "true"')
    assert.deepEqual(writes.slice(2), [['104', true], ['103', true]])
    await click('trigger(edition())')
    await wait('!panel() && trigger(edition()).innerText.includes("仅浏览")')
    await click('edition().children[1]')
    await click('edition().children[1]')
    await click('edition().querySelector("[aria-label=歌曲操作]")')
    await wait('rowMenu()?.querySelector("[aria-label=稍后播放]")')
    assert.ok(await js('rowMenu().querySelector("[aria-label=稍后播放]").hasAttribute("disabled")'))
    assert.equal(await js('menuLabels().some(name => ["播放", "下载"].includes(name))'), false)
    key('Escape')
    await wait('!document.querySelector("[role=toolbar][aria-hidden=false]")')
    assert.equal(heard.length, played)
    // scroll 事件会关闭行菜单，先等虚拟列表应用滚动，再开始范围选择。
    await js(`new Promise(resolve => {
      songs().scrollTop = 0
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
    })`)
    await wait('songs().scrollTop === 0 && getComputedStyle(edition()).pointerEvents !== "none"')
    const editionIndex = await js('Number(edition().querySelector(".num").textContent) - 1')
    await modifierClick(editionIndex)
    await modifierClick(editionIndex + 1)
    await click('songAt(' + (editionIndex + 1) + ').querySelector("[aria-label=歌曲操作]")')
    await wait('rowMenu() && menuLabels().includes("下载（1 首）")')
    await click('rowMenu().querySelector("[aria-label^=下载]")')
    await wait('document.querySelector("[data-lx-modal] main h2")?.innerText.includes("已选择 1 首歌曲")')
    await click('document.querySelector("[data-lx-modal] main button")')
    await wait('!document.querySelector("[data-lx-modal]")')
    assert.equal(downloads.length, 3)
    assert.deepEqual(downloads.at(-1), ['kw_8', '128k'])
    console.log('PASS browse-only release selection, like targets and batch restrictions')

    await js('window.browseReleases = false; window.failLookup = true; pickSource("kw")')
    await wait('query().get("source") === "kw" && trigger()?.textContent.trim() === "音质"')
    await wait('heart()?.ariaBusy === "true" && heart().ariaLabel.includes("正在匹配")')
    await wait('heart()?.ariaLabel.includes("点击重试")')
    await js('window.failLookup = false')
    await click('heart()')
    await wait('heart()?.ariaPressed === "true"')
    assert.equal(writes.length, 4)
    await js('lxData.appSetting["list.actionButtonsVisible"] = true; lxData.appSetting["download.enable"] = false')
    await hover('queryHeading()')
    await wait('getComputedStyle(rows()[1].querySelector("[aria-label=加入歌单]").parentElement).opacity === "1"')
    await click('trigger()')
    await wait('panel()')
    assert.equal(await js('panel().querySelectorAll("tr").length'), 1)
    assert.equal(await js('panel().innerText.includes("下载") || !!mainRow().querySelector("[aria-label=下载]")'), false)
    assert.equal(await js('mainRow().children[1].innerText.includes("Hi-Res")'), false)
    await js('window.standardOnly = true')
    const autoAttempt = heard.length
    failPlay = 'kw_1_flac'
    await click('mainRow().querySelector(".num button")')
    await playing('kw_1')
    assert.deepEqual(heard.slice(autoAttempt), ['kw_1_flac', fallbackKey])
    const cached = async key => {
      const cacheKey = cacheKeys.get(key)
      if (!cacheKey) return null
      const entry = await global.lx.worker.dbService.getMusicUrlCache(cacheKey)
      return entry?.url ?? null
    }
    assert.equal(await cached(fallbackKey), preview(fallbackKey))
    assert.equal(await cached(primaryKey), null)
    const replay = async () => {
      await click('mainRow().querySelector(".num button")')
      await delay(150)
      await playing('kw_1')
    }
    await click('sourceRow("酷我").querySelector("td button")')
    await wait('sourceRow("酷我").querySelector("td button").ariaPressed === "true"')
    await replay()
    assert.deepEqual(standardRequests, ['kg', 'kw'])
    assert.equal(await cached(primaryKey), preview(primaryKey))
    // 备用来源命中缓存也不能覆盖刚才手选的酷我地址。
    await click('panel().querySelector("button")')
    await replay()
    assert.deepEqual(standardRequests, ['kg', 'kw'])
    assert.equal(await cached(fallbackKey), preview(fallbackKey))
    assert.equal(await cached(primaryKey), preview(primaryKey))
    console.log('PASS fresh and cached fallback URLs only belong to their actual source')
    failPlay = null
    await js('window.standardOnly = false')
    const beforeChoice = heard.length
    await click('hq()')
    await wait('hq().ariaPressed === "true"')
    assert.equal(heard.length, beforeChoice)
    await replay()
    assert.equal(await js('mainRow().ariaCurrent'), 'true')
    assert.equal(heard.at(-1), 'kw_1_320k')
    await js('lxData.appSetting["common.sourceNameType"] = "alias"')
    await wait('panel().innerText.includes("小蜗音乐")')
    const theme = require('../src/common/theme/index.json').find(t => t.id === 'black').config
    await js('setTheme(' + JSON.stringify({ ...theme.themeColors, ...theme.extInfo }) + '); i18n.setLanguage("en-us"); true')
    await wait('panel()?.innerText.includes("Automatic")')
    await capture(wc, 'single-dark')
    console.log('PASS single source, matching retry, aliases, always-visible controls and download switch')

    await js('window.pauseLookup = true')
    await click('refreshButton()')
    const paused = 'heart(byArtist("尼奥"))'
    await wait(paused + '?.ariaLabel === i18n.t("likes_match_paused")')
    assert.equal(await js(paused + '.ariaDisabled'), 'true')
    await hover(paused)
    await wait('heartTips().includes(byArtist("尼奥"))')
    await hover('queryHeading()')
    await wait('!heartTips().length')
    await js(paused + '.focus()')
    await wait('heartTips().includes(byArtist("尼奥"))')
    key('Enter')
    key('Escape')
    await wait('!heartTips().length && document.activeElement === ' + paused)
    assert.equal(await js('heart().ariaPressed'), 'true')
    assert.equal(writes.length, 4)
    console.log('PASS paused lookup tooltip, keyboard dismissal and existing likes')
  }
  return { handle, response, settings, run }
}

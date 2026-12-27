// 按需手工运行的固定数据性能基准（全部使用临时目录，不接触个人数据，不阻断 CI）。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')

// npm run test:perf -- --full 使用 10 万首独立歌曲、5 万首大单及 20 次常规采样。
const { benchLibrary, statistics, benchB0, b0Metadata } = require('./library-perf.cjs')

function makeWav(durationSec = 1) {
  const sampleRate = 8000
  const dataLen = sampleRate * 2 * durationSec
  const buf = Buffer.alloc(44 + dataLen)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataLen, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataLen, 40)
  return buf
}

async function benchSqlite(tmpDir) {
  const { init, getDB, close } = require('@main/worker/dbService/db')
  const { prepareStatement } = require('@main/worker/dbService/statementCache')
  init(tmpDir)
  const db = getDB()
  try {
    const insertUrl = db.prepare('INSERT INTO music_url (id, url) VALUES (?, ?)')
    const tx = db.transaction(() => {
      for (let i = 0; i < 10_000; i++) insertUrl.run(`kw_${i}`, `https://example.invalid/${i}.mp3`)
    })
    tx()
    const samples = []
    for (let round = 0; round < 20; round++) {
      const t0 = performance.now()
      for (let i = 0; i < 400; i++) {
        prepareStatement(db, 'SELECT url FROM music_url WHERE id = ?').get(`kw_${(i * 19 + round) % 10_000}`)
      }
      samples.push(performance.now() - t0)
    }
    const stats = statistics(samples)
    return { url400P50Ms: stats.p50Ms, url400P95Ms: stats.p95Ms, samples: stats.samples, url400MaxMs: stats.maxMs }
  } finally {
    close()
  }
}

function benchListSearch() {
  const { searchListMusicCached } = require('@renderer/worker/main/list')
  const items = Array.from({ length: 10_000 }, (_, i) => ({
    id: `song_${i}`,
    name: i % 10 === 0 ? `星辰大海 ${i}` : `Track Name ${i}`,
    singer: `Artist ${i % 120}`,
    albumName: `Album ${i % 60}`,
  }))
  const start = performance.now()
  searchListMusicCached({ listId: 'perf_10k', version: 1, text: '星辰', items })
  const indexAndFirstSearchMs = +(performance.now() - start).toFixed(2)
  const samples = []
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now()
    searchListMusicCached({ listId: 'perf_10k', version: 1, text: i % 2 === 0 ? '星海' : 'Artist 1' })
    samples.push(performance.now() - t0)
  }
  const tLong0 = performance.now()
  searchListMusicCached({ listId: 'perf_10k', version: 1, text: 'a'.repeat(18) + 'z' })
  const longNonMatchMs = +(performance.now() - tLong0).toFixed(2)
  const stats = statistics(samples)
  return { cached10kP50Ms: stats.p50Ms, cached10kP95Ms: stats.p95Ms, samples: stats.samples, cached10kMaxMs: stats.maxMs, indexAndFirstSearchMs, longNonMatchMs }
}

async function benchLocalImport(tmpDir) {
  const wavDir = path.join(tmpDir, 'wavs')
  fs.mkdirSync(wavDir, { recursive: true })
  const wav = makeWav(1)
  const files = []
  for (let i = 0; i < 60; i++) {
    const f = path.join(wavDir, `track_${String(i).padStart(3, '0')}.wav`)
    fs.writeFileSync(f, wav)
    files.push(f)
  }
  const { createLocalMusicInfos, clearLocalMusicInfoCache } = require('@renderer/worker/main/list')
  clearLocalMusicInfoCache()
  const t0 = performance.now()
  await createLocalMusicInfos(files)
  const t1 = performance.now()
  await createLocalMusicInfos(files)
  const t2 = performance.now()
  return { count: files.length, coldMs: +(t1 - t0).toFixed(2), cachedMs: +(t2 - t1).toFixed(2) }
}

function benchPlaylistCache() {
  if (typeof global.document === 'undefined') {
    global.document = { createElement: () => ({}), getElementsByTagName: () => [{ textContent: '' }], documentElement: { classList: { add() {}, remove() {} } } }
  }
  if (typeof global.window === 'undefined') global.window = { lx: {}, lxData: {} }
  const { allMusicList } = require('@renderer/store/list/listManage/state')
  const { setMusicList } = require('@renderer/store/list/listManage/action')
  const { resetListCacheState, getListCacheLimit } = require('@renderer/store/list/listManage/cache')
  resetListCacheState()
  allMusicList.clear()
  for (let l = 0; l < 15; l++) {
    setMusicList(`perf_list_${l}`, Array.from({ length: 5000 }, (_, i) => ({
      id: `perf_list_${l}_${i}`,
      name: `Song ${i}`,
      singer: `Artist ${i % 100}`,
      source: 'kw',
      interval: '03:30',
      meta: { songId: `${i}`, albumName: `Album ${i % 50}`, qualitys: [], _qualitys: {} },
    })))
  }
  const result = {
    limit: getListCacheLimit(),
    retainedLists: allMusicList.size,
    retainedTracks: [...allMusicList.values()].reduce((sum, list) => sum + list.length, 0),
  }
  allMusicList.clear()
  return result
}

;(async() => {
  const only = process.argv.includes('--b0-only')
  const full = process.argv.includes('--full') || (only && !process.argv.includes('--quick'))
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-perf-'))
  const log = console.log
  try {
    // 保留 stdout 给单份 JSON，避免数据库的启动提示混入报告。
    console.log = (...args) => { if (args[0] !== 'db inited') console.error(...args) }
    const report = b0Metadata('node-unit', {
      coldStart: 'reopened-connection', search: 'page-open / index-hit / new-revision',
      ids: 'page-open-first-ids', writes: 'verified-order', sync: 'trimmed / immediate-repeat',
    })
    if (!only) Object.assign(report, {
      sqlite: await benchSqlite(tmpDir),
      listSearch10k: benchListSearch(),
      localImport60Wav: await benchLocalImport(tmpDir),
      playlistCache15x5k: benchPlaylistCache(),
      library: await benchLibrary(path.join(tmpDir, 'library'), full),
    })
    report.b0 = await benchB0(path.join(tmpDir, 'b0'), full)
    log(JSON.stringify(report, null, 2))
  } finally {
    console.log = log
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})().catch(err => {
  // 写入或内容对照失败后，后续样本已失去可比性，终止本次基准。
  console.error(JSON.stringify({ failures: 1 }))
  console.error(err)
  process.exit(1)
})

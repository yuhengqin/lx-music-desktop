const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { getMusicFilePic, getMusicFileLyric } = require('@renderer/worker/main/music')
const { tranditionalize } = require('@renderer/utils/simplify-chinese-main')
const appSetting = {}
const stub = (id, exports) => { require.cache[require.resolve(id)] = { exports, loaded: true } }
const db = new (require('better-sqlite3'))(':memory:')
db.exec(require('@main/worker/dbService/tables').default.get('lyric'))
test.after(() => db.close())
stub('@main/worker/dbService/db', { getDB: () => db })
const lyrics = require('@main/worker/dbService/modules/lyric')
// 保留歌词的 IPC 分流和 SQLite 读写，只替换 Electron 传输与外部音源。
const handles = new Map()
stub('electron', {
  ipcMain: { handle: (name, fn) => handles.set(name, fn) },
  ipcRenderer: { invoke: (name, params) => handles.get(name)({}, params) },
})
stub('@main/modules/winMain/main', {})
global.lx = { worker: { dbService: lyrics } }
require('@main/modules/winMain/rendererEvent/music').default()
global.window = {
  lx: { worker: { main: { getMusicFileLyric } }, apiInitPromise: [Promise.resolve(true)] },
  performance,
  requestAnimationFrame() {},
  cancelAnimationFrame() {},
  i18n: { t: key => key },
}
const LinePlayer = require('@common/utils/lyric-font-player/line-player').default
const localApi = { getLyric() { throw new Error('unavailable') } }
const sdk = { findMusic: async() => [], wy: { getLyric() { throw new Error('unavailable') } } }
stub('@renderer/utils/musicSdk', sdk)
stub('@renderer/utils/musicSdk/api-source', { apis: () => localApi })
stub('@renderer/store/setting', { appSetting })
stub('@renderer/utils', { langS2T: async text => tranditionalize(text), toNewMusicInfo: info => info, toOldMusicInfo: info => info })
for (const id of ['@renderer/store', '@renderer/store/utils', '@renderer/store/list/action', '@renderer/store/download/utils']) stub(id, {})
const { saveLyric, saveLyricEdited } = require('@renderer/utils/ipc')
const { getLyricInfo } = require('@renderer/core/music')
const { buildLyricInfo } = require('@renderer/core/music/utils')

test('简繁转换分别保留编辑和原始歌词的偏移、译文、罗马音与逐字歌词', async() => {
  const lines = (offset, text) => ({
    lyric: '[offset:' + offset + ']\n[00:01.00]' + text,
    tlyric: '[00:01.00]译文' + text,
    rlyric: '[00:01.00]roma' + offset,
    lxlyric: '[offset:' + offset + ']\n[00:01.00]<0,100>' + text,
  })
  const input = { ...lines(240, '编辑'), rawlrcInfo: lines(-80, '原词') }
  appSetting['player.isS2t'] = true
  assert.deepEqual(await buildLyricInfo(input), {
    ...lines(240, '編輯'),
    tlyric: '[00:01.00]譯文編輯',
    rawlrcInfo: { ...lines(-80, '原詞'), tlyric: '[00:01.00]譯文原詞' },
  })
  const noRaw = await buildLyricInfo(lines(10, '原词'))
  assert.equal(noRaw.rawlrcInfo.lyric, noRaw.lyric)
  assert.equal(noRaw.lyric, '[offset:10]\n[00:01.00]原詞')
  appSetting['player.isS2t'] = false
  assert.deepEqual(await buildLyricInfo(input), { ...lines(240, '编辑'), rawlrcInfo: lines(-80, '原词') })
})

// 仅含 ID3v2.3 标签和填充字节，无音频。
function writeTags(file, id, lyric = '[00:00.00]Sample ' + id) {
  const frame = (name, data) => {
    const header = Buffer.alloc(10)
    header.write(name)
    header.writeUInt32BE(data.length, 4)
    return Buffer.concat([header, data])
  }
  const tags = Buffer.concat([
    frame('USLT', Buffer.from('\x00eng\x00' + lyric)),
    frame('APIC', Buffer.from('\x00image/png\x00\x03\x00cover ' + id)),
  ])
  const header = Buffer.from('ID3\x03\0\0\0\0\0\0')
  header[9] = tags.length
  fs.writeFileSync(file, Buffer.concat([header, tags, Buffer.alloc(512)]))
  fs.utimesSync(file, 100, 100)
}

const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-tags-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'sample.mp3')
  writeTags(file, 1)
  return file
}
const checkTags = async(file, id) => {
  const [picture, lyrics] = await Promise.all([getMusicFilePic(file), getMusicFileLyric(file)])
  assert.equal(picture, 'data:image/png;base64,' + Buffer.from('cover ' + id).toString('base64'))
  assert.equal(lyrics.lyric, '[00:00.00]Sample ' + id)
}

test('同路径等长文件替换且修改时间相同，封面与歌词读取新文件并共享解析', async t => {
  const file = fixture(t)
  const open = t.mock.method(fs.promises, 'open')
  await checkTags(file, 1)
  await checkTags(file, 1)
  assert.equal(open.mock.callCount(), 1)
  writeTags(file + '.tmp', 2)
  fs.renameSync(file + '.tmp', file)
  await checkTags(file, 2)
  assert.equal(open.mock.callCount(), 2)
  fs.unlinkSync(file)
  assert.equal(await getMusicFileLyric(file), null)
  writeTags(file, 3)
  await checkTags(file, 3)
})

const localSong = file => ({ id: file, name: 'sample', singer: '', source: 'local', interval: '01:40', meta: { filePath: file, albumName: '' } })
const loadLocal = file => getLyricInfo({ musicInfo: localSong(file) })
const onlineSong = id => ({ id, name: 'sample', singer: '', source: 'wy', interval: '01:40', meta: {} })

test('文件只有纯文本时，播放在线时间歌词并缓存可显示的原词', async t => {
  const file = fixture(t)
  writeTags(file, 1, 'Plain lyrics without time tags')
  assert.equal((await getMusicFileLyric(file)).lyric, 'Plain lyrics without time tags')
  const online = { lyric: '[00:01.00]First\n[00:02.00]Second' }
  const requests = t.mock.method(localApi, 'getLyric', () => ({ promise: Promise.resolve(online) }))
  const player = new LinePlayer()
  player.setLyric((await loadLocal(file)).lyric)
  assert.deepEqual(player.lines.map(line => line.text), ['First', 'Second'])
  assert.deepEqual(lyrics.getRawLyric(file), online)
  assert.deepEqual(await loadLocal(file), { ...online, rawlrcInfo: online })
  assert.equal(requests.mock.callCount(), 1)
})

test('空时间行和本地音源的纯文本都不能截断备用取词，播放器能解析的文件歌词仍优先', async t => {
  const file = fixture(t)
  writeTags(file, 1, '[00:01.00][00:02.00]\nPlain text')
  const match = onlineSong('wy_plain')
  const raw = { lyric: '[00:01.00]原词', tlyric: '', rlyric: '', lxlyric: '' }
  lyrics.rawLyricAdd(match.id, raw)
  t.mock.method(localApi, 'getLyric', () => ({ promise: Promise.resolve({ lyric: 'Untimed' }) }))
  t.mock.method(sdk, 'findMusic', async() => [match])
  assert.deepEqual(await loadLocal(file), { ...raw, rawlrcInfo: raw })
  writeTags(file, 2, '[1.250]Local lyrics')
  assert.equal((await loadLocal(file)).lyric, '[1.250]Local lyrics')
})

test('文件无可播放行时保留本地用户的时间歌词及其在线原词', async t => {
  const file = fixture(t)
  writeTags(file, 1, 'Plain lyrics without time tags')
  const raw = { lyric: '[00:01.00]原词' }
  const edited = { lyric: '[offset:100]\n[00:01.00]编辑' }
  lyrics.rawLyricAdd(file, raw)
  await saveLyricEdited(localSong(file), edited)
  assert.deepEqual(await loadLocal(file), { ...edited, rawlrcInfo: raw })
})

test('普通歌词只有纯文本，开启逐字播放时保留文件中可播放的逐字歌词', async t => {
  const file = fixture(t)
  const lxlyric = '[00:01.00]<0,100>Word'
  writeTags(file, 1, 'Plain text\n[awlrc:awlrc:' + Buffer.from(lxlyric).toString('base64') + ']')
  lyrics.rawLyricAdd(file, { lyric: '[00:01.00]在线原词' })
  appSetting['player.isPlayLxlrc'] = true
  t.after(() => { delete appSetting['player.isPlayLxlrc'] })
  assert.equal((await getMusicFileLyric(file)).lxlyric, lxlyric)
  assert.equal((await loadLocal(file)).lxlyric, lxlyric)
  appSetting['player.isPlayLxlrc'] = false
  assert.equal((await loadLocal(file)).lyric, '[00:01.00]在线原词')
})

test('本地匹配只借用备用曲目的原词，替换文件后不会将备用编辑当成本地编辑', async t => {
  const file = fixture(t)
  writeTags(file, 1, '')
  const match = onlineSong('wy_match')
  const raw = { lyric: '[00:01.00]原词', tlyric: '', rlyric: '', lxlyric: '' }
  const edited = { ...raw, lyric: '[offset:350]\n' + raw.lyric, tlyric: '[00:01.00]自定义译文' }
  lyrics.rawLyricAdd(match.id, raw)
  await saveLyricEdited(match, edited)
  t.mock.method(sdk, 'findMusic', async() => [match])

  const first = await loadLocal(file)
  writeTags(file + '.tmp', 2)
  fs.renameSync(file + '.tmp', file)
  const local = { lyric: '[00:00.00]Sample 2' }
  assert.deepEqual(await loadLocal(file), { ...local, rawlrcInfo: local })
  assert.deepEqual(lyrics.getEditedLyric(file), { lyric: '' })
  assert.deepEqual(lyrics.getRawLyric(file), raw)
  assert.deepEqual(first, { ...raw, rawlrcInfo: raw })
  assert.deepEqual(await getLyricInfo({ musicInfo: match }), { ...edited, rawlrcInfo: raw })
})

test('备用曲目只有编辑、没有原词时重新取词，不把编辑存入本地缓存', async t => {
  const file = fixture(t)
  writeTags(file, 1, '')
  const match = onlineSong('wy_edited')
  const edited = { lyric: '[00:01.00]自定义', tlyric: '', rlyric: '', lxlyric: '' }
  await saveLyricEdited(match, edited)
  const raw = { lyric: '[00:01.00]新原词', tlyric: '', rlyric: '', lxlyric: '' }
  t.mock.method(sdk, 'findMusic', async() => [match])
  t.mock.method(sdk.wy, 'getLyric', () => ({ promise: Promise.resolve(raw) }))
  assert.deepEqual(await loadLocal(file), { ...raw, rawlrcInfo: raw })
  assert.deepEqual(lyrics.getRawLyric(file), raw)
  assert.deepEqual(lyrics.getEditedLyric(file), { lyric: '' })
  assert.deepEqual(lyrics.getEditedLyric(match.id), edited)
})

test('自动缓存播放器歌词只更新原词，不能覆盖明确保存的本地编辑', async t => {
  const local = localSong(fixture(t))
  const edited = { lyric: '[00:01.00]本地编辑' }
  await saveLyricEdited(local, edited)
  const raw = { lyric: '[00:01.00]原词' }
  await saveLyric(local, { lyric: '[00:01.00]其他曲目编辑', rawlrcInfo: raw })
  assert.deepEqual(lyrics.getPlayerLyric(local.id), { ...edited, rawlrcInfo: raw })
})

test('同路径替换后播放新文件的歌词，文件缺失时仍能回退到在线缓存', async t => {
  const file = fixture(t)
  const cached = { lyric: '[00:00.00]Sample 1', tlyric: '[00:00.00]旧译文' }
  lyrics.rawLyricAdd(file, cached)
  assert.equal((await loadLocal(file)).lyric, cached.lyric)
  writeTags(file + '.tmp', 2)
  fs.renameSync(file + '.tmp', file)
  const local = { lyric: '[00:00.00]Sample 2' }
  assert.deepEqual(await loadLocal(file), { ...local, rawlrcInfo: local })
  fs.unlinkSync(file)
  assert.deepEqual(await loadLocal(file), { ...cached, rawlrcInfo: cached })
})

test('本地歌词保留实际编辑，包括正文与文件或在线缓存相同的译文编辑，重置以文件为准', async t => {
  const file = fixture(t)
  const local = { lyric: '[00:00.00]Sample 1' }
  const cached = { lyric: '[00:00.00]在线原文' }
  lyrics.rawLyricAdd(file, cached)
  for (const lyric of [local.lyric, cached.lyric, '[offset:350]\n' + local.lyric]) {
    const edited = { lyric, tlyric: '[00:00.00]自定义译文' }
    lyrics.editedLyricAdd(file, edited)
    assert.deepEqual(await loadLocal(file), { ...edited, rawlrcInfo: local })
  }
  lyrics.editedLyricRemove([file])
  assert.deepEqual(await loadLocal(file), { ...local, rawlrcInfo: local })
})

test('同一文件首次解析失败后可重试，成功后封面和歌词复用元数据', async t => {
  const file = fixture(t)
  const open = t.mock.method(fs.promises, 'open')
  const warn = t.mock.method(console, 'warn', () => {})
  const error = new Error('busy')
  open.mock.mockImplementationOnce(async() => { throw error })
  assert.equal(await getMusicFilePic(file), '')
  assert.equal(warn.mock.calls[0].arguments.at(-1), error)
  await checkTags(file, 1)
  assert.equal(open.mock.callCount(), 2)
})

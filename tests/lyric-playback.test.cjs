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
global.window = { lx: { worker: { main: { getMusicFileLyric } } } }
stub('@renderer/store/setting', { appSetting })
stub('@renderer/utils', { langS2T: async text => tranditionalize(text) })
stub('@renderer/utils/ipc', {
  getPlayerLyric: async song => lyrics.getPlayerLyric(song.id),
  getLyricEdited: async song => lyrics.getEditedLyric(song.id),
})
for (const id of ['@renderer/store', '@renderer/store/utils', '@renderer/store/list/action', '@renderer/store/download/utils', '@renderer/utils/musicSdk', '@renderer/utils/musicSdk/api-source']) stub(id, {})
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
function writeTags(file, id) {
  const frame = (name, data) => {
    const header = Buffer.alloc(10)
    header.write(name)
    header.writeUInt32BE(data.length, 4)
    return Buffer.concat([header, data])
  }
  const tags = Buffer.concat([
    frame('USLT', Buffer.from('\x00eng\x00[00:00.00]Sample ' + id)),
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

const loadLocal = file => getLyricInfo({ musicInfo: { id: file, source: 'local', meta: { filePath: file } } })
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

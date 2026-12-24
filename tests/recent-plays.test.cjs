const test = require('node:test')
const assert = require('node:assert/strict')
const Database = require('better-sqlite3')
const { default: tables, DB_VERSION } = require('@main/worker/dbService/tables')
const migrate = require('@main/worker/dbService/migrate').default
const verifyDB = require('@main/worker/dbService/verifyDB').default
let db
require.cache[require.resolve('@main/worker/dbService/db')] = { exports: { getDB: () => db }, loaded: true }
const { recordRecentPlay, getRecentPlays, removeRecentPlays } = require('@main/worker/dbService/modules/recentPlay')

const start = (id, playedAt = 1) => ({
  musicInfo: { id, name: '同名', singer: '歌手', source: id.split('_')[0], meta: { songId: id.split('_')[1], albumName: '' } },
  playedAt,
})
const ids = () => getRecentPlays().map(row => row.musicInfo.id)
test.beforeEach(() => { db = new Database(':memory:') })
test.afterEach(() => { db.close() })

for (const version of ['1', '2', '3', '4', '5', DB_VERSION]) {
  test('数据库 v' + version + ' 初始化后可幂等打开，最近播放独立于歌单', () => {
    for (const [name, schema] of tables) {
      if (version === '1' && name === 'dislike_list') continue
      if (version < '3' && name === 'my_list_source_sync') continue
      if (version < '4' && name === 'recent_play') continue
      if (version < '6' && name === 'music_url_cache') continue
      if (version < '5' && ['idx_music_url_id', 'idx_lyric_lookup', 'idx_music_list_lookup'].includes(name)) continue
      db.exec(schema)
    }
    db.prepare('INSERT INTO db_info (field_name, field_value) VALUES (?, ?)').run('version', version)
    migrate(db)
    recordRecentPlay(start('wy_1'))
    migrate(db)
    assert.ok(verifyDB(db))
    assert.deepEqual(ids(), ['wy_1'])
    assert.equal(db.prepare('SELECT COUNT(*) FROM my_list').pluck().get(), 0)
  })
}

test('只按曲目 ID 去重，同毫秒重播更新快照并置顶，旧选区不误删新播放', () => {
  db.exec(tables.get('recent_play'))
  recordRecentPlay(start('wy_1'))
  recordRecentPlay(start('kw_1'))
  const old = getRecentPlays()
  const download = { ...start('wy_1'), downloadId: 'download_1' }
  download.musicInfo.name = '新标题'
  recordRecentPlay(download)
  assert.deepEqual(ids(), ['wy_1', 'kw_1'])
  assert.deepEqual(getRecentPlays()[0], { ...download, sequence: 3 })
  removeRecentPlays(old.map(row => row.sequence))
  assert.deepEqual(ids(), ['wy_1'])
  recordRecentPlay(start('wy_1', 500))
  assert.equal(getRecentPlays()[0].downloadId, undefined)
  assert.equal(getRecentPlays()[0].playedAt, 500)
  assert.throws(() => recordRecentPlay(start('', 0)), /Invalid/)
  assert.throws(() => recordRecentPlay({ ...start('wy_1'), downloadId: 1 }), /Invalid/)
  assert.throws(() => removeRecentPlays([4, null]), /Invalid/)
  assert.deepEqual(ids(), ['wy_1'])
})

test('保留最近 300 首，不按天淘汰，重播不占新名额，清空不影响其他表', () => {
  db.exec(tables.get('recent_play'))
  db.exec(tables.get('my_list'))
  db.exec("INSERT INTO my_list (id, name, position) VALUES ('a','A',0)")
  for (let i = 1; i <= 300; i++) recordRecentPlay(start('wy_' + i))
  recordRecentPlay(start('wy_1', Date.now()))
  assert.equal(ids().length, 300)
  assert.equal(ids().at(-1), 'wy_2')
  recordRecentPlay(start('wy_301', Date.now()))
  assert.equal(ids().length, 300)
  assert.deepEqual(ids().slice(0, 3), ['wy_301', 'wy_1', 'wy_300'])
  assert.equal(ids().at(-1), 'wy_3')
  removeRecentPlays(getRecentPlays().map(row => row.sequence))
  assert.deepEqual(ids(), [])
  assert.equal(db.prepare('SELECT name FROM my_list').pluck().get(), 'A')
})

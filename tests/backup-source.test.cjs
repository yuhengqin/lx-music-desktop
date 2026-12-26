const test = require('node:test')
const assert = require('node:assert/strict')
const { parseBackup } = require('@common/utils/backup')

// 使用各来源的实际歌曲转换，隔离 HTTP 和浏览器的 HTML 解码。
const sdk = { sources: [] }
const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
stub('@renderer/utils/musicSdk', sdk)
stub('@renderer/utils/musicSdk/platformRequest', { httpFetch() { throw new Error('unexpected request') } })
global.document = { getElementsByTagName: () => [] }
const utils = require('@renderer/utils')
delete global.document
const tx = require('@renderer/utils/musicSdk/tx/songList').default
const kg = require('@renderer/utils/musicSdk/kg/leaderboard').default
const { filterMusicInfoListV5 } = require('@renderer/utils/musicSdk/mg/musicInfo')
const lists = require('@renderer/store/songList/action')
const boards = require('@renderer/store/leaderboard/action')
const { loadCompleteSourceList } = require('@renderer/store/list/loadCompleteSourceList')

test('来源列表或歌曲音质有空位时不能跳过空位后覆盖原有歌单', async() => {
  const song = { source: 'kw', name: '曲目', songmid: 1, types: [], _types: {} }
  const load = async list => loadCompleteSourceList(async() => ({ list, total: list.length, limit: 2 }))
  await assert.rejects(load([{ ...song, types: Array(1) }]), /incomplete source list/)
  const list = [song]
  list.length = 2
  await assert.rejects(load(list), /incomplete source list/)
})

for (const [source, key, valid, convert] of [
  ['tx', 'media_mid', 'media', (id, value) => tx.filterListDetail([{
    mid: 's' + id,
    id,
    title: '歌曲' + id,
    singer: [],
    album: { name: '专辑', mid: 'a' },
    interval: 180,
    file: { media_mid: value, size_128mp3: 1, size_320mp3: 0, size_flac: 0, size_hires: 0 },
  }])[0]],
  ['kg', 'hash', 'hash', (id, value) => kg.filterData([{
    audio_id: id,
    hash: value,
    songname: '歌曲' + id,
    authors: [],
    remark: '专辑',
    duration: 180,
    filesize: 1,
    '320filesize': 0,
    sqfilesize: 0,
    filesize_high: 0,
  }])[0]],
  ['mg', 'copyrightId', 123, (id, value) => filterMusicInfoListV5([{
    songId: id, copyrightId: value, songName: '歌曲' + id, singerList: [], album: '专辑', duration: 180,
  }])[0]],
]) {
  test(source + ' 缺少 ' + key + ' 时还能浏览，整页和分页完整更新均拒绝，合法歌曲可备份恢复', async t => {
    t.mock.method(utils, 'decodeName', String)
    let field
    const songs = () => [convert(1, valid), convert(2, field)]
    sdk[source] = {
      songList: { getListDetail: async() => ({ source, list: songs(), total: 2, limit: 2 }) },
      leaderboard: { getList: async(_, page) => ({ source, list: [songs()[page - 1]], total: 2, limit: 1 }) },
    }
    const loadList = () => lists.getListDetailAll('1', source, true, true)
    const loadBoard = () => boards.getListDetailAll(source + '__1', true, true)
    assert.equal((await lists.getListDetail('1', source, 1, true)).list.length, 2)
    for (field of [undefined, null, ' ', {}]) {
      await assert.rejects(loadList(), /incomplete source list/)
      await assert.rejects(loadBoard(), /incomplete source list/)
    }
    field = valid
    for (const list of [await loadList(), await loadBoard()]) {
      const backup = { type: 'playListPart_v2', data: { id: 'saved', name: '已收藏', list } }
      const [restored] = parseBackup(JSON.parse(JSON.stringify(backup)), 'part').lists
      assert.deepEqual(restored.list.map(item => item.name), ['歌曲1', '歌曲2'])
      if (source === 'mg') assert.equal(restored.list[1].meta.copyrightId, '123')
    }
  })
}

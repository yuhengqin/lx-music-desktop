const test = require('node:test')
const assert = require('node:assert/strict')

const calls = { kw: 0, kg: 0 }
const lists = {
  kw: ['晴天', '后来', '夜曲', '夜曲', ' 七里香 ', '', null, '红豆'],
  kg: ['遇见', '七里香', ...Array.from({ length: 18 }, (_, i) => '歌曲' + i), '后来'],
}
const sdk = { sources: Object.keys(lists).map(id => ({ id })) }
for (const { id } of sdk.sources) {
  sdk[id] = { hotSearch: { async getList() {
    calls[id]++
    return { source: id, list: lists[id] }
  } } }
}
require.cache[require.resolve('@renderer/utils/musicSdk')] = { exports: sdk, loaded: true }
const { getList } = require('@renderer/store/hotSearch')

test('聚合热搜按平台计数，首次与缓存都只取各平台前 20 个不同热词', async() => {
  const [first, single] = await Promise.all([getList('all'), getList('kw')])
  assert.deepEqual(single, ['晴天', '后来', '夜曲', '七里香', '红豆'])
  assert.deepEqual(first.slice(0, 5), ['七里香', '晴天', '遇见', '后来', '夜曲'])
  assert.deepEqual(await getList('all'), first)
  assert.deepEqual(calls, { kw: 1, kg: 1 })
})

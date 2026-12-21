const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSearchCandidateGroups, readSearchQuerySummary } = require('@renderer/utils/searchCandidates')

const base = {
  inSearch: false,
  suggestions: null,
  previousText: '毛不易',
  history: ['周杰伦', '毛不易', '林俊杰'],
  hot: ['平凡之路', '周杰伦'],
  showHistory: true,
  showHot: true,
}

test('非搜索页分组：上次搜索在前，历史排除重复词，空设置跳过整组', () => {
  const groups = buildSearchCandidateGroups(base)
  assert.deepEqual(groups.map(g => g.key), ['previous', 'history', 'hot'])
  assert.equal(groups[0].items.length, 1)
  assert.deepEqual(groups[1].items.map(i => i.text), ['周杰伦', '林俊杰'])
  // 历史项保留原始下标，右键移除才会删除真实记录。
  assert.deepEqual(groups[1].items.map(i => i.historyIndex), [0, 2])
  assert.deepEqual(groups[2].items.map(i => i.text), ['平凡之路', '周杰伦'])
  assert.equal(groups.some(g => g.label || g.items.some(i => i.label)), false)
})

test('搜索页不显示上次搜索，组视图只保留可用分组', () => {
  const groups = buildSearchCandidateGroups({ ...base, inSearch: true })
  assert.deepEqual(groups.map(g => g.key), ['history', 'hot'])
  assert.deepEqual(groups[0].items.map(i => i.text), ['周杰伦', '毛不易', '林俊杰'])
  const disabled = buildSearchCandidateGroups({ ...base, inSearch: true, showHistory: false, showHot: false })
  assert.deepEqual(disabled, [])
  const noHistory = buildSearchCandidateGroups({ ...base, showHistory: true, history: ['毛不易'] })
  assert.deepEqual(noHistory.map(g => g.key), ['previous', 'hot'])
})

test('联想视图只出现联想，空联想或失败不构造分组', () => {
  const groups = buildSearchCandidateGroups({ ...base, suggestions: ['毛不易 消愁', '毛不易 平凡的一天'] })
  assert.deepEqual(groups.map(g => g.key), ['tips'])
  assert.deepEqual(groups[0].items.map(i => i.text), ['毛不易 消愁', '毛不易 平凡的一天'])
  assert.deepEqual(buildSearchCandidateGroups({ ...base, suggestions: [] }), [])
})

test('热门搜索跳过空词与重复词，按来源顺序最多展示五项', () => {
  const hot = ['  晴天 ', '', '晴天', '   ', '夜曲', '七里香', '红豆', '小半', '后来']
  const groups = buildSearchCandidateGroups({ ...base, hot })
  assert.deepEqual(groups.at(-1).items.map(i => i.text), ['晴天', '夜曲', '七里香', '红豆', '小半'])
  assert.deepEqual(buildSearchCandidateGroups({ ...base, inSearch: true, history: [], hot: [' '] }), [])
})

test('上次搜索摘要使用默认值与合法页码', () => {
  assert.deepEqual(readSearchQuerySummary({ text: '许嵩', source: 'kw', type: 'songlist', page: '3' }), {
    text: '许嵩', source: 'kw', type: 'songlist', page: 3,
  })
  assert.deepEqual(readSearchQuerySummary({}), { text: '', source: null, type: 'music', page: 1 })
  assert.equal(readSearchQuerySummary({ page: 'x' }).page, 1)
  assert.equal(readSearchQuerySummary({ source: '' }).source, null)
})

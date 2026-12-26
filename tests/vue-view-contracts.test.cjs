const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')
const { compileFunction } = require('node:vm')
const ts = require('typescript')
const { compileScript, parse } = require('vue/compiler-sfc')
const vue = require('vue')

function listScript(name, overrides = {}) {
  const file = path.resolve(__dirname, '../src/renderer/views/List', name)
  const source = fs.readFileSync(file, 'utf8')
  const script = file.endsWith('.vue') ? parse(source, { filename: file }).descriptor.script.content : source
  const { outputText } = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const mocks = {
    '@common/utils/vueTools': vue,
    '@renderer/store/list/action': { setActiveDisplayListId: () => () => {} },
    '@renderer/utils/data': { getListPrevSelectId: async() => 'previous' },
    '@renderer/store/player/recentPlays': { RECENT_VIEW: 'recent' },
    ...overrides,
  }
  const mod = {}
  const load = createRequire(file)
  const run = compileFunction(outputText, ['exports', 'require'], { filename: file })
  run(mod, id => mocks[id] ?? (id.startsWith('.') && !id.endsWith('.vue') ? load(id) : {}))
  return mod.default
}

test('列表路由不把重复的歌单参数用作缓存键', async() => {
  let redirect
  await listScript('index.vue').beforeRouteEnter({ path: '/list', query: { id: ['A', 'B'] } }, {}, value => { redirect = value })
  assert.deepEqual(redirect, { path: '/list', query: { id: 'previous' } })
})

const scrollCases = [
  ['0', 0], ['4', 4], ['004', 4], [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  [['3'], null], [['3', '7'], null], ['-1', null], ['9007199254740992', null], ['9'.repeat(310), null],
  ['1.5', null], ['1e2', null], ['0x7', null], [' 0', null], ['', null], [null, null], [undefined, null],
]

test('列表路由更新保留零位置，拒绝多值、负数、溢出及无效下标', () => {
  const route = listScript('index.vue')
  const positions = []
  const musicList = { handleRestoreScroll: index => positions.push(index) }
  const view = { musicList, $refs: { musicList } }
  for (const [scrollIndex] of scrollCases) {
    route.beforeRouteUpdate.call(view, { query: { id: 'A', scrollIndex } }, { query: { id: 'A' } })
  }
  assert.deepEqual(positions, scrollCases.map(([, expected]) => expected))
})

test('首次挂载列表保留零位置，无效下标沿用保存位置，消费后清除定位参数', async() => {
  let mount
  const route = {}
  const replaced = []
  const useListScroll = listScript('MusicList/useListScroll.js', {
    '@common/utils/vueTools': { onMounted(fn) { mount = fn }, onBeforeUnmount() {} },
    '@common/utils/vueRouter': { useRoute: () => route, useRouter: () => ({ replace: to => replaced.push(to) }) },
    '@renderer/utils/data': { getListPosition: async() => 74 },
    '@renderer/store/setting': { appSetting: { 'list.isSaveScrollLocation': true } },
  })
  const positions = []
  const listRef = vue.shallowRef({
    scrollToIndex: (index, offset, animate) => positions.push([index, animate]),
    scrollToRowPosition: row => positions.push(['saved', row]),
  })
  for (const [scrollIndex] of scrollCases) {
    route.query = { id: 'A', scrollIndex }
    let pending
    const { restoreScroll } = useListScroll({
      props: { listId: 'A' },
      listRef,
      list: vue.ref(['song']),
      handleRestoreScroll(index, animate) { pending = restoreScroll(index, animate) },
    })
    mount()
    await pending
    assert.deepEqual(replaced.splice(0), scrollIndex == null ? [] : [{ path: '/list', query: { id: 'A', updated: true } }])
  }
  assert.deepEqual(positions, scrollCases.map(([, expected]) => expected == null ? ['saved', 2] : [expected, false]))
})

test('歌单标签浮层忽略触发按钮内部点击，外部点击关闭', () => {
  const file = path.resolve(__dirname, '../src/renderer/views/songList/List/components/TagList.vue')
  const { descriptor } = parse(fs.readFileSync(file, 'utf8'), { filename: file })
  const { content } = compileScript(descriptor, { id: 'tags' })
  const { outputText } = ts.transpileModule(content, {
    fileName: 'TagList.js',
    compilerOptions: { allowJs: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const mocks = {
    '@common/utils/vueTools': { ...vue, onMounted() {}, onBeforeUnmount() {} },
    '@common/utils/vueRouter': { useRouter() {}, useRoute() {} },
    '@renderer/plugins/i18n': { useI18n: () => key => key },
    '@renderer/store/songList/state': { tags: { kw: { hotTag: [], tags: [] } } },
    '@renderer/store/songList/action': {},
  }
  const mod = {}
  const run = compileFunction(outputText, ['exports', 'require', 'HTMLElement', 'window'], { filename: file })
  run(mod, id => mocks[id], class HTMLElement {}, { i18n: { t: key => key } })
  const scope = vue.effectScope()
  try {
    const panel = scope.run(() => mod.default.setup({ source: 'kw', tagId: '' }, { expose() {} }))
    const icon = {}
    panel.dom_btn.value = { contains: node => node === icon }
    panel.handleShow()
    panel.handleHide({ target: icon })
    assert.equal(panel.popupVisible.value, true)
    panel.handleHide({ target: {} })
    assert.equal(panel.popupVisible.value, false)
  } finally {
    scope.stop()
  }
})

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { compileFunction } = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')
const { downloadList, downloadStatus } = require('@renderer/store/download/state')

const mock = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const ids = list => list.map(task => task.id)
const calls = []
mock('@renderer/store/download/action', {
  getDownloadList: async() => downloadList,
  removeDownloadTasks: ids => calls.push(['remove', ...ids]),
  pauseDownloadTasks: tasks => calls.push(['pause', ...ids(tasks)]),
  startDownloadTasks: tasks => calls.push(['start', ...ids(tasks)]),
})
mock('@renderer/utils/compositions/useSongRowHeight', { useSongRowHeight: () => 40 })
mock('@renderer/utils/compositions/useSearchReturn', { createSearchReturn: () => () => null })
mock('@renderer/store/player/state', { playMusicInfo: {} })
mock('@renderer/store/player/action', { addTempPlayList: list => calls.push(['playLater', ...ids(list.map(item => item.musicInfo))]) })
mock('@renderer/core/player', { playList: (_, index) => calls.push(['play', downloadList[index].id]) })
mock('@renderer/store/setting', { appSetting: {} })
mock('@renderer/plugins/i18n', { useI18n: () => key => key })
mock('@renderer/utils', { formatMusicName: (_, name) => name })
mock('@renderer/utils/musicSdk/wy/heartMode', { seedId: () => null })
mock('@common/utils/vueRouter', { useRouter: () => ({}) })
for (const id of ['@common/utils/electron', '@common/utils/nodejs', '@renderer/core/player/heartMode',
  '@renderer/utils/musicSdk', '@renderer/utils/ipc', '@renderer/utils/searchNavigation']) mock(id, {})

const filename = require.resolve('@renderer/views/Download/index.vue')
const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename })
const { outputText } = ts.transpileModule(descriptor.script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
})
const component = {}
compileFunction(outputText, ['exports', 'require'], { filename })(component, createRequire(filename))
const render = vue.compile(descriptor.template.content)
const task = (id, status = downloadStatus.RUN) => ({
  id, status, isComplate: status === downloadStatus.COMPLETED, metadata: { musicInfo: { name: id, source: 'kw' } },
})

// 挂载下载页的实际模板、选区和菜单逻辑，保留虚拟行事件以模拟刷新前的点击。
async function mount(t, tasks) {
  calls.length = 0
  downloadList.splice(0, downloadList.length, ...tasks)
  const keys = new EventEmitter()
  let time = 0
  global.window = { key_event: keys, i18n: { t: key => key }, performance: { now: () => time } }
  const rows = new Map()
  const renderer = vue.createRenderer({
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    patchProp() {},
    insert() {},
    remove() {},
    parentNode() {},
    nextSibling() {},
    setElementText() {},
  })
  const app = renderer.createApp({ ...component.default, render })
  app.config.globalProperties.$style = {}
  app.config.globalProperties.$t = key => key
  app.component('base-virtualized-list', {
    props: ['list'],
    render() {
      rows.clear()
      this.list.forEach((item, index) => rows.set(item.id, this.$slots.default({ item, index })[0]))
      return vue.h('div')
    },
  })
  for (const name of ['base-tab', 'base-menu', 'common-list-add-modal', 'common-netease-like-btn', 'material-list-buttons']) {
    app.component(name, () => null)
  }
  const vm = app.mount({})
  t.after(() => {
    app.unmount()
    delete global.window
    delete global.document
  })
  await vue.nextTick()
  await vue.nextTick()
  const tab = async id => {
    vm.activeTab = id
    await vue.nextTick()
  }
  const select = (id, modifier = 'mod') => {
    time += 500
    keys.emit(`key_${modifier}_down`)
    rows.get(id).props.onClick({})
    keys.emit(`key_${modifier}_up`)
  }
  const open = async id => {
    rows.get(id).props.onContextmenu({ pageX: 10, pageY: 20 })
    await vue.nextTick()
    assert.equal(vm.isShowItemMenu, true)
  }
  const run = action => vm.handleMenuClick(vm.menus.find(item => item.action === action && !item.hide))
  return { vm, rows, tab, select, open, run, keys }
}

test('下载中选 A，切到已完成右键删除 B 时只提交 B', async t => {
  const ui = await mount(t, [task('A'), task('B', downloadStatus.COMPLETED)])
  await ui.tab('runing')
  ui.select('A')
  assert.deepEqual(ids(ui.vm.selectedList), ['A'])
  await ui.tab('finished')
  await ui.open('B')
  ui.run('remove')
  assert.deepEqual(calls, [['remove', 'B']])
})

test('右键菜单跟随原任务，前一行移除后不误删下一行，目标消失则取消', async t => {
  const ui = await mount(t, [task('A'), task('B'), task('C')])
  await ui.open('B')
  downloadList.shift()
  await vue.nextTick()
  ui.run('remove')
  assert.deepEqual(calls, [['remove', 'B']])
  await ui.open('B')
  downloadList.shift()
  await vue.nextTick()
  assert.equal(ui.vm.isShowItemMenu, false)
  ui.run('remove')
  assert.deepEqual(calls, [['remove', 'B']])
})

test('全选只选当前标签，菜单打开后变成隐藏的任务不参与批量操作', async t => {
  const ui = await mount(t, [task('A'), task('B'), task('C', downloadStatus.PAUSE), task('D')])
  await ui.tab('runing')
  global.document = { activeElement: ui.vm.listRef.$el }
  ui.keys.emit('key_mod+a_down', { event: { target: {}, preventDefault() {} } })
  assert.deepEqual(ids(ui.vm.selectedList), ['A', 'B', 'D'])
  await ui.open('B')
  downloadList[0].status = downloadStatus.PAUSE
  ui.run('pause')
  assert.deepEqual(calls, [['pause', 'B', 'D']])
})

test('右键未选中行只作用于该行，选区内批量操作保留选择顺序', async t => {
  const ui = await mount(t, [task('A'), task('B'), task('C')])
  ui.select('B')
  ui.select('A')
  await ui.open('C')
  ui.run('remove')
  assert.deepEqual(calls, [['remove', 'C']])
  await ui.open('B')
  ui.run('remove')
  assert.deepEqual(calls.at(-1), ['remove', 'B', 'A'])
})

test('列表插入时 Shift 选区从原任务开始，状态变化后不恢复隐藏过的旧选区', async t => {
  const ui = await mount(t, [task('A'), task('B'), task('C')])
  await ui.tab('runing')
  ui.select('B')
  downloadList.unshift(task('D'))
  await vue.nextTick()
  ui.select('C', 'shift')
  assert.deepEqual(ids(ui.vm.selectedList), ['B', 'C'])
  downloadList[2].status = downloadStatus.PAUSE
  await vue.nextTick()
  downloadList[2].status = downloadStatus.RUN
  await vue.nextTick()
  assert.deepEqual(ids(ui.vm.selectedList), ['C'])
})

test('切换标签取消原菜单，虚拟列表残留的隐藏行事件不能操作新行', async t => {
  const ui = await mount(t, [task('A'), task('B', downloadStatus.COMPLETED)])
  const row = ui.rows.get('A')
  await ui.open('B')
  await ui.tab('finished')
  assert.equal(ui.vm.isShowItemMenu, false)
  row.props.onContextmenu({})
  await vue.nextTick()
  ui.run('remove')
  row.children.at(-1).children[0].props.onBtnClick({ action: 'remove', index: 0 })
  assert.deepEqual(calls, [])
})

test('双击和行内按钮识别任务，移位后同一行号的两次点击不触发播放', async t => {
  const ui = await mount(t, [task('A', downloadStatus.COMPLETED), task('B', downloadStatus.COMPLETED)])
  const row = ui.rows.get('B')
  ui.rows.get('A').props.onClick({})
  downloadList.shift()
  await vue.nextTick()
  ui.rows.get('B').props.onClick({})
  assert.deepEqual(calls, [])
  ui.rows.get('B').props.onClick({})
  row.children.at(-1).children[0].props.onBtnClick({ action: 'remove', index: 1 })
  assert.deepEqual(calls, [['play', 'B'], ['remove', 'B']])
})

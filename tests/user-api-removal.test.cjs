const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { compileFunction } = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')
const { descriptor } = parse(readFileSync(require.resolve('@renderer/views/Setting/components/UserApiModal.vue'), 'utf8'))
const { outputText } = ts.transpileModule(descriptor.script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const loadComponent = compileFunction(outputText, ['exports', 'require', 'document'])
const render = vue.compile(require('pug').render(descriptor.template.content, { doctype: 'html' }))
const a = { id: 'user_api_a', name: 'A' }
const b = { id: 'user_api_b', name: 'B' }

// 运行弹窗的 Pug 模板、事件绑定和 Vue 响应式列表，隔离脚本导入及主进程存储。
function mount(t, { list = [a, b], builtin = [], remove = async ids => list.filter(api => !ids.includes(api.id)) } = {}) {
  const userApi = vue.reactive({ list })
  const appSetting = vue.reactive({ 'common.apiSource': a.id })
  const writes = []
  const removeUserApi = t.mock.fn(remove)
  const modules = {
    '@common/utils/vueTools': vue,
    '@renderer/store': { userApi },
    '@renderer/store/setting': { appSetting, updateSetting: setting => writes.push(setting['common.apiSource']) },
    '@renderer/utils/ipc': { removeUserApi },
    '@renderer/utils/musicSdk/api-source-info': { default: builtin },
    './UserApiOnlineImportModal.vue': { default: () => null },
  }
  const exports = {}
  loadComponent(exports, id => modules[id] ?? {}, { activeElement: null })
  const nodes = new Set()
  const renderer = vue.createRenderer({
    createElement: tag => ({ tag }),
    createText: text => ({ text }),
    createComment: () => ({}),
    setElementText(node, text) { node.text = text },
    patchProp(node, key, prev, value) { node[key] = value },
    insert(node) { nodes.add(node) },
    remove(node) { nodes.delete(node) },
    parentNode() {},
    nextSibling() {},
  })
  const app = renderer.createApp({ ...exports.default, render }, { modelValue: true })
  const i18n = require('../src/lang').createI18n()
  i18n.setLanguage('zh-cn')
  app.config.globalProperties.$t = i18n.t.bind(i18n)
  app.config.globalProperties.$style = {}
  app.component('material-modal', { render() { return vue.h('div', this.$slots.default()) } })
  app.component('base-checkbox', () => null)
  app.component('base-btn', { render() { return vue.h('button', this.$slots.default()) } })
  app.mount({})
  t.after(() => app.unmount())
  const click = index => {
    const button = [...nodes].filter(node => node.tag === 'button' && node['aria-label'])[index]
    return button.onClick({ currentTarget: button, stopPropagation() {} })
  }
  return { click, userApi, appSetting, writes, removeUserApi, alert: () => [...nodes].find(node => node.role === 'alert') }
}

test('移除当前首个自定义源后，只从主进程返回的剩余源中选择备选', async t => {
  const c = { id: 'user_api_c', name: 'C' }
  const ui = mount(t, { builtin: [{ id: 'off', disabled: true }], remove: async() => [c, b] })
  await ui.click(0)
  assert.deepEqual(ui.removeUserApi.mock.calls[0].arguments, [[a.id]])
  assert.deepEqual(ui.userApi.list, [c, b])
  assert.deepEqual(ui.writes, [c.id])
})

test('移除唯一自定义源且无内置源时清空选择', async t => {
  const ui = mount(t, { list: [a] })
  await ui.click(0)
  assert.deepEqual(ui.userApi.list, [])
  assert.deepEqual(ui.writes, [''])
})

test('移除当前源仍优先回退到可用内置源，移除其他源不改选择', async t => {
  const ui = mount(t, { builtin: [{ id: 'builtin', disabled: false }] })
  await ui.click(0)
  assert.deepEqual(ui.writes, ['builtin'])
  const other = mount(t)
  await other.click(1)
  assert.deepEqual(other.userApi.list, [a])
  assert.deepEqual(other.writes, [])
})

for (const [reason, remove] of [
  ['请求失败', async() => { throw new Error('disk error') }],
  ['返回列表仍包含原音源', async() => [a, b]],
]) {
  test('移除' + reason + '时不修改选择和列表，提示错误并允许重试', async t => {
    const errors = t.mock.method(console, 'error', () => {})
    const ui = mount(t, { remove })
    await ui.click(0)
    assert.deepEqual(ui.writes, [])
    assert.deepEqual(ui.userApi.list, [a, b])
    assert.equal(errors.mock.callCount(), 1)
    assert.match(ui.alert().text, /未能移除.*A.*重试/)
    ui.removeUserApi.mock.mockImplementation(async() => [b])
    await ui.click(0)
    assert.deepEqual(ui.writes, [b.id])
    assert.deepEqual(ui.userApi.list, [b])
  })
}

test('移除等待期间不提前改设置、重复提交或覆盖用户的新选择', async t => {
  const pending = Promise.withResolvers()
  const ui = mount(t, { remove: () => pending.promise })
  const first = ui.click(0)
  const again = ui.click(0)
  assert.deepEqual(ui.writes, [])
  ui.appSetting['common.apiSource'] = b.id
  pending.resolve([b])
  await Promise.all([first, again])
  assert.equal(ui.removeUserApi.mock.callCount(), 1)
  assert.deepEqual(ui.writes, [])
  assert.deepEqual(ui.userApi.list, [b])
})

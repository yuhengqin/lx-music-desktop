const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { setTimeout: flush } = require('node:timers/promises')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')
const { descriptor } = parse(readFileSync(require.resolve('@renderer/views/Setting/components/SettingHotKey.vue'), 'utf8'))
const { outputText } = ts.transpileModule(descriptor.script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const render = vue.compile(require('pug').render(descriptor.template.content, { doctype: 'html' }))

const local = { name: 'player_prev', action: 'prev' }
const globalKey = { name: 'player_next', action: 'next' }

async function settings(t, { registered = true, oldKey = 'mod+f2', register = () => true } = {}) {
  const appHotKeyConfig = {
    local: { enable: true, keys: { 'mod+f1': local } },
    global: { enable: true, keys: oldKey ? { [oldKey]: globalKey } : {} },
  }
  const window = { lx: { appHotKeyConfig }, app_event: new EventEmitter() }
  const actions = []
  const messages = require('../src/lang/zh-cn.json')
  const translate = (key, values) => messages[key]?.replace('{key}', values?.key) ?? key
  const modules = {
    '@common/utils': { isMac: false },
    '@common/utils/vueTools': vue,
    '@renderer/plugins/i18n': { useI18n: () => translate },
    '@renderer/utils/ipc': {
      allHotKeys: { local: [local], global: [globalKey] },
      hotKeySetEnable: async() => {},
      hotKeyGetStatus: async() => new Map([[oldKey, { status: registered, info: globalKey }]]),
      hotKeySetConfig: async action => {
        actions.push(structuredClone(action))
        return action.action === 'register' ? register() : true
      },
    },
  }
  const exports = {}
  new Function('exports', 'require', 'window', outputText)(exports, id => modules[id], window)
  // 运行实际的 Pug 模板和 Vue 事件绑定，使用内存节点代替桌面窗口。
  const nodes = new Set()
  const renderer = vue.createRenderer({
    createElement: tag => ({ tag }),
    createText: text => ({ text }),
    createComment: () => ({}),
    setElementText(node, text) { node.text = text },
    patchProp(node, key, prev, value) { node[key] = value },
    insert(node) { nodes.add(node) },
    remove(node) { nodes.delete(node) },
    parentNode() {}, nextSibling() {},
  })
  const component = { ...exports.default, render }
  const app = renderer.createApp({ render: () => vue.h('dl', [vue.h(component)]) })
  app.config.globalProperties.$style = { hotKeyFailed: 'failed' }
  app.config.globalProperties.$t = translate
  app.component('base-checkbox', () => null)
  app.component('base-input', { props: ['modelValue'], render() { return vue.h('input', { value: this.modelValue }) } })
  app.mount({})
  t.after(() => app.unmount())
  await vue.nextTick()
  const [localInput, globalInput] = [...nodes].filter(node => node.tag === 'input')
  const edit = async(input, key) => {
    input.onFocus({ target: input })
    await flush()
    if (key) window.app_event.emit('keyDown', { key, type: 'down', event: { preventDefault() {} } })
    await vue.nextTick()
    input.onBlur({ target: input })
    await flush()
    assert.equal(window.lx.isEditingHotKey, false)
  }
  return { actions, appHotKeyConfig, localInput, globalInput, edit, alert: () => [...nodes].find(node => node.role === 'alert') }
}

test('从主进程返回的 Map 读取全局快捷键失败状态', async t => {
  const { globalInput } = await settings(t, { registered: false })
  assert.match(globalInput.class, /failed/)
})

for (const [reason, register] of [
  ['返回 false ', () => false],
  ['抛出异常', () => { throw new Error('registration unavailable') }],
]) {
  test('全局快捷键注册' + reason + '时恢复原值，保留本地冲突键并提示，重试成功才替换', async t => {
    t.mock.method(console, 'error', error => assert.equal(error.message, 'registration unavailable'))
    let retry = false
    const ui = await settings(t, { register: () => retry || register() })
    const before = structuredClone(ui.appHotKeyConfig)
    await ui.edit(ui.globalInput, 'mod+f1')
    assert.deepEqual(ui.actions.map(item => item.action), ['register'])
    assert.deepEqual(ui.appHotKeyConfig, before)
    assert.equal(ui.globalInput.value, 'Ctrl + F2')
    assert.match(ui.alert().text, /Ctrl \+ F1/)
    assert.equal(ui.globalInput['aria-describedby'], ui.alert().id)
    retry = true
    await ui.edit(ui.globalInput, 'mod+f3')
    assert.equal(ui.alert(), undefined)
    assert.equal(ui.globalInput.value, 'Ctrl + F3')
    assert.deepEqual(ui.actions.slice(1).map(item => item.action), ['register', 'unregister', 'config'])
    assert.equal(ui.actions[2].data, 'mod+f2')
    assert.deepEqual(ui.actions[3].data.global.keys, { 'mod+f3': globalKey })
  })
}

test('未设置的全局快捷键注册失败后仍为空', async t => {
  const ui = await settings(t, { oldKey: '', register: () => false })
  await ui.edit(ui.globalInput, 'f4')
  assert.equal(ui.globalInput.value, '')
  assert.deepEqual(ui.appHotKeyConfig.global.keys, {})
  assert.match(ui.alert().text, /F4/)
})

test('编辑软件内快捷键不注销原本地键，全局键清除时注销一次', async t => {
  const ui = await settings(t)
  await ui.edit(ui.localInput, 'mod+f3')
  await ui.edit(ui.globalInput, 'backspace')
  assert.deepEqual(ui.actions.map(item => item.action), ['config', 'unregister', 'config'])
  assert.equal(ui.actions[1].data, 'mod+f2')
  assert.deepEqual(ui.appHotKeyConfig.global.keys, {})
})

test('软件内快捷键接管全局组合时只注销被替换的全局键', async t => {
  const ui = await settings(t)
  await ui.edit(ui.localInput, 'mod+f2')
  assert.deepEqual(ui.actions.map(item => item.action), ['unregister', 'config'])
  assert.equal(ui.actions[0].data, 'mod+f2')
  assert.deepEqual(ui.appHotKeyConfig.global.keys, {})
  assert.deepEqual(ui.appHotKeyConfig.local.keys, { 'mod+f2': local })
})

test('不输入或重复原键时不改配置，也不尝试替换绑定', async t => {
  const ui = await settings(t)
  await ui.edit(ui.globalInput)
  await ui.edit(ui.globalInput, 'mod+f2')
  assert.deepEqual(ui.actions, [])
  assert.equal(ui.globalInput.value, 'Ctrl + F2')
})

test('四种语言均包含失败提示和冲突按键', () => {
  for (const locale of ['zh-cn', 'zh-tw', 'en-us', 'ko-kr']) {
    assert.match(require('../src/lang/' + locale + '.json').setting__hot_key_register_failed, /\{key\}/)
  }
})

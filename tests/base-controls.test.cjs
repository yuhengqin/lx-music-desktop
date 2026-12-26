const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { setImmediate: flush } = require('node:timers/promises')
const { compileFunction } = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')

// 与设置页测试一样，编译真实组件和模板，只用内存节点替代浏览器。
function loadComponent(file, modules = {}, document = new EventTarget()) {
  const { descriptor } = parse(readFileSync(require.resolve('@renderer/' + file + '.vue'), 'utf8'))
  const { outputText } = ts.transpileModule(descriptor.script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  const run = compileFunction(outputText, ['exports', 'require', 'window', 'document'], { filename: file })
  const window = Object.assign(new EventTarget(), { HTMLElement: Element, HTMLInputElement: InputElement })
  run(exports, id => modules[id] ?? require(id), window, document)
  return { ...exports.default, render: vue.compile(descriptor.template.content) }
}

class Element extends EventTarget {
  constructor(tag) {
    super()
    this.tag = tag
    this.childNodes = []
    this.scrollTop = 0
    this.clientHeight = 40
  }

  get children() { return this.childNodes.filter(node => node.tag) }
  get parentNode() { return this.parentElement }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1)
    node.parentElement = null
  }
}

class InputElement extends Element {}

const renderer = vue.createRenderer({
  querySelector: () => new Element('target'),
  createElement: tag => tag === 'input' ? new InputElement(tag) : new Element(tag),
  createText: text => ({ text }),
  createComment: () => ({}),
  setElementText(node, text) { node.text = text },
  patchProp(node, key, prev, value) { node[key] = value },
  insert(node, parent, anchor) {
    node.parentElement = parent
    parent.childNodes.splice(anchor ? parent.childNodes.indexOf(anchor) : parent.childNodes.length, 0, node)
  },
  remove(node) { node.parentElement?.removeChild(node) },
  parentNode: node => node.parentElement,
  nextSibling(node) {
    const siblings = node.parentElement.childNodes
    return siblings[siblings.indexOf(node) + 1]
  },
})

test('基础音乐列表按可见范围渲染默认插槽，滚动和清空时回收旧行', async t => {
  const MusicList = loadComponent('components/base/MusicList')
  const list = vue.ref(Array.from({ length: 6 }, (_, id) => ({ id, name: '曲目' + id })))
  const app = renderer.createApp({
    render: () => vue.h(MusicList, { list: list.value, keyName: 'id', itemHeight: 20 }, {
      default: ({ item, index }) => vue.h('span', index + '-' + item.name),
    }),
  })
  const root = new Element('root')
  app.mount(root)
  t.after(() => app.unmount())
  const container = root.children[0]
  const rows = () => container.children[0].children.map(el => [el.style.top, el.children[0].text])
  await vue.nextTick()
  assert.deepEqual(rows(), [['0px', '0-曲目0'], ['20px', '1-曲目1'], ['40px', '2-曲目2']])
  container.scrollTop = 20
  container.dispatchEvent(new Event('scroll'))
  await vue.nextTick()
  assert.deepEqual(rows(), [['20px', '1-曲目1'], ['40px', '2-曲目2'], ['60px', '3-曲目3']])
  list.value = []
  await flush()
  assert.deepEqual(rows(), [])
})

test('菜单的 inert 布尔属性始终与隐藏状态同步', () => {
  const Menu = loadComponent('components/base/Menu', { '@renderer/store/setting': { appSetting: {} } })
  for (const modelValue of [false, true]) {
    const vnode = Menu.render({ modelValue, menus: [], $style: {}, keyboard: false, menuStyles: {}, navigate() {} }, [])
    const { props } = vnode.children[0]
    assert.equal(props.inert, !modelValue)
    assert.equal(props['aria-hidden'], !modelValue)
  }
})

test('输入框保留未裁剪的输入，变更和回车提交时仍去除首尾空格', t => {
  const Input = loadComponent('components/base/Input', { '@common/utils/electron': {} })
  const events = []
  const app = renderer.createApp(Input, {
    trim: false,
    'onUpdate:modelValue': value => events.push(['input', value]),
    onChange: value => events.push(['change', value]),
    onSubmit: value => events.push(['submit', value]),
  })
  app.config.globalProperties.$style = {}
  const input = app.mount(new Element('root')).$el
  t.after(() => app.unmount())
  input.value = '  search  '
  input.onInput({ target: input })
  input.onChange({ target: input })
  input.onKeyup({ target: input, key: 'Enter' })
  input.onChange({ target: null })
  assert.deepEqual(events, [['input', '  search  '], ['change', 'search'], ['submit', 'search']])
})

test('复选框的原生输入与键盘操作都按当前选中状态更新数组', t => {
  const Checkbox = loadComponent('components/base/Checkbox')
  const values = []
  const app = renderer.createApp(Checkbox, {
    id: 'choice', modelValue: ['a'], value: 'b', 'onUpdate:modelValue': value => values.push(value),
  })
  app.config.globalProperties.$style = {}
  const root = app.mount(new Element('root')).$el
  t.after(() => app.unmount())
  const [input, label] = root.children
  input.checked = true
  input.onInput({ target: input })
  label.children[0].onKeydown({ key: ' ', preventDefault() {}, stopPropagation() {} })
  assert.equal(input.checked, false)
  assert.deepEqual(values, [['a', 'b'], ['a']])
})

for (const [type, modelValue, value, expected, key] of [
  ['开关', false, undefined, true, ' '],
  ['多选', ['a'], 'b', ['a', 'b'], 'Enter'],
  ['单选', 'a', 'b', 'b', 'Enter'],
]) {
  test(type + '禁用后退出 Tab 顺序，残留键盘和输入事件不能改值', async t => {
    const Checkbox = loadComponent('components/base/Checkbox')
    const disabled = vue.ref(false)
    const changes = []
    const app = renderer.createApp({
      render: () => vue.h(Checkbox, {
        id: 'choice',
        modelValue,
        value,
        need: type === '单选',
        disabled: disabled.value,
        'onUpdate:modelValue': value => changes.push(['update', value]),
        onChange: value => changes.push(['change', value]),
      }),
    })
    app.config.globalProperties.$style = {}
    const [input, label] = app.mount(new Element('root')).$el.children
    t.after(() => app.unmount())
    const button = label.children[0]
    const press = key => button.onKeydown({ key, preventDefault() {}, stopPropagation() {} })
    disabled.value = true
    await vue.nextTick()
    assert.equal(button['aria-disabled'], true)
    assert.equal(input.disabled, true)
    press(' ')
    assert.equal(input.checked, false)
    press('Enter')
    input.onInput({ target: input })
    assert.deepEqual(changes, [])
    assert.ok(button.tabindex == null || Number(button.tabindex) < 0)
    disabled.value = false
    await vue.nextTick()
    assert.equal(Number(button.tabindex), 0)
    press(key)
    if (type === '单选') press(key)
    assert.deepEqual(changes, [['update', expected], ['change', expected]])
  })
}

test('选择列表缺少定位父元素时不偏移，恢复布局后仍按可用高度向上展开', async t => {
  const Selection = loadComponent('components/base/Selection')
  const app = renderer.createApp(Selection, {
    list: [{ id: 1, name: '第一项' }], modelValue: 1, itemName: 'name', itemKey: 'id',
  })
  app.config.globalProperties.$style = {}
  const vm = app.mount(new Element('root'))
  t.after(() => app.unmount())
  vm.show = true
  await vue.nextTick()
  const list = vm.$refs.dom_list
  list.offsetParent = null
  assert.equal(vm.handleGetOffset(), 0)
  list.offsetParent = vm.$el
  vm.$el.offsetParent = { clientHeight: 100, scrollTop: 0 }
  vm.$el.offsetTop = 80
  list.children.find(el => el.tag === 'li').offsetTop = 30
  vm.handleShow()
  await vue.nextTick()
  assert.equal(list.style.transform, 'scaleY(1) translateY(-25px)')
  assert.equal(list.scrollTop, 30 - list.clientHeight * 0.38)
})

test('弹窗在 DOM 更新前卸载时不访问已移除的容器，也不影响下次弹窗的层级', () => {
  let afterMount
  const Modal = loadComponent('components/material/Modal', {
    '@common/utils/common': {},
    '@common/utils/vueTools': { ...vue, nextTick(fn) { afterMount = fn } },
    '@renderer/store/setting': { appSetting: {} },
  })
  const app = renderer.createApp(Modal, { show: true })
  const vm = app.mount(new Element('root'))
  app.unmount()
  afterMount()
  assert.equal(vm.showContent, false)
  const next = renderer.createApp(Modal, { show: true, teleport: '#panel' })
  const filter = next.mount(new Element('root')).filter
  next.unmount()
  assert.equal(filter, false)
})

test('多选项对话框打开后聚焦确认按钮，Tab 和 Shift+Tab 在首尾按钮间循环', async t => {
  const document = {}
  const Dialog = loadComponent('plugins/Dialog/Dialog', {
    '@renderer/components/material/Modal.vue': { default: { render() { return vue.h('div', this.$slots.default()) } } },
    '@renderer/components/base/Btn.vue': { default: loadComponent('components/base/Btn') },
    '@renderer/plugins/i18n': { useI18n: () => key => key },
  }, document)
  const app = renderer.createApp(Dialog)
  app.config.globalProperties.$style = {}
  const vm = app.mount(new Element('root'))
  t.after(() => app.unmount())
  vm.showCancel = vm.visible = true
  vm.alternateButtonText = '合并'
  await vue.nextTick()
  const [first, , last] = vm.$el.children.at(-1).children
  first.focus = () => { document.activeElement = first }
  last.focus = () => { document.activeElement = last }
  vm.$el.onAfterEnter()
  assert.equal(document.activeElement, last)
  const tab = { key: 'Tab', preventDefault() {} }
  vm.$el.onKeydown(tab)
  assert.equal(document.activeElement, first)
  vm.$el.onKeydown({ ...tab, shiftKey: true })
  assert.equal(document.activeElement, last)
})

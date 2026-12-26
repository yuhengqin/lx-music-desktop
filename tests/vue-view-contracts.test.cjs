const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { compileScript, parse } = require('vue/compiler-sfc')
const vue = require('vue')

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
  new Function('exports', 'require', 'HTMLElement', 'window', outputText)(mod, id => mocks[id], class HTMLElement {}, { i18n: { t: key => key } })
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

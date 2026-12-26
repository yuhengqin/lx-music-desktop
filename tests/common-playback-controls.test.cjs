const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { compileFunction } = require('node:vm')
const ts = require('typescript')
const vue = require('vue')
const { compileScript, parse } = require('vue/compiler-sfc')

function component(name, modules) {
  const filename = require.resolve('@renderer/components/' + name + '.vue')
  const { descriptor } = parse(readFileSync(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: name, inlineTemplate: true })
  const { outputText } = ts.transpileModule(script.content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const exports = {}
  const run = compileFunction(outputText, ['exports', 'require', 'window'], { filename })
  run(exports, id => modules[id], new EventTarget())
  if (!descriptor.scriptSetup) exports.default.render = vue.compile(descriptor.template.content)
  return exports.default
}

// 运行真实的按钮、输入框与父组件。用内存节点记录焦点，不访问桌面或用户配置。
function mountEditor(name) {
  const saved = []
  const save = preset => saved.push(preset.name)
  const translate = key => key
  let pending
  const modules = {
    vue,
    '@common/utils/vueTools': { ...vue, nextTick: callback => (pending = vue.nextTick(callback)) },
    '@renderer/utils/compositions/useKeyDown': { default: () => vue.ref(false) },
    '@root/lang': { useI18n: () => translate },
    '@renderer/store/list/state': { defaultList: { id: 'default' }, loveList: { id: 'love' }, userLists: [] },
    '@renderer/store/list/action': { createUserList: save },
    '@renderer/store/setting': { appSetting: {} },
    '@renderer/store/soundEffect': { saveUserEQPreset: save, saveUserConvolutionPreset: save },
  }
  const nodes = []
  const focused = []
  const renderer = vue.createRenderer({
    createElement: tag => ({ tag, focus() { focused.push(this) } }),
    createComment: () => ({}),
    createText: text => ({ text }),
    setElementText(node, text) { node.text = text },
    patchProp(node, key, prev, value) { node[key] = value },
    insert(node) { nodes.push(node) },
    remove() {},
    parentNode() {},
    nextSibling() {},
  })
  const app = renderer.createApp(component('common/' + name, modules))
  app.config.globalProperties.$style = { editing: 'editing' }
  app.config.globalProperties.$t = translate
  app.component('material-modal', { render() { return vue.h('section', this.$slots.default()) } })
  app.component('svg-icon', () => null)
  app.component('base-btn', component('base/Btn', modules))
  app.component('base-input', component('base/Input', modules))
  app.mount({})
  const input = nodes.find(node => node.tag === 'input')
  const button = nodes.find(node => node.tag === 'button' && ['lists__new_list_btn', 'player__sound_effect_biquad_filter_save_btn'].includes(node['aria-label']))
  const click = () => {
    const event = { currentTarget: button }
    button.onClick(event)
    event.currentTarget = null
    return pending ?? vue.nextTick()
  }
  return { click, focused, input, saved, unmount: () => app.unmount() }
}

for (const name of ['ListAddModal', 'SoundEffectBtn/AddEQPresetBtn', 'SoundEffectBtn/AddConvolutionPresetBtn']) {
  test(name + ' 在点击结束后聚焦名称输入框，失焦只保存一次', async t => {
    const editor = mountEditor(name)
    t.after(editor.unmount)
    await editor.click()
    assert.deepEqual(editor.focused, [editor.input])
    editor.input.value = '测试'
    editor.input.onBlur({ target: editor.input })
    editor.input.onBlur({ target: editor.input })
    assert.deepEqual(editor.saved, ['测试'])
  })

  test(name + ' 在下一次渲染前卸载时不再尝试聚焦', async() => {
    const editor = mountEditor(name)
    const tick = editor.click()
    editor.unmount()
    await tick
    assert.deepEqual(editor.focused, [])
    assert.deepEqual(editor.saved, [])
  })
}

test('红心按钮接受带空 query 的网易云歌曲，换成待匹配歌曲时禁用', t => {
  const song = { source: 'wy', meta: { songId: '1' }, query: null }
  const props = vue.shallowReactive({ music: song })
  const likes = []
  const button = component('common/NeteaseLikeBtn', {
    vue,
    '@common/utils/vueTools': vue,
    '@renderer/plugins/i18n': { useI18n: () => key => key },
    '@renderer/store/heartMode/account': { account: vue.ref({ ready: true }) },
    '@renderer/store/heartMode/likeMatch': { indexLikedSongs: () => ({}), likeLookup: song => ({ query: { song } }) },
    '@renderer/utils/musicSdk/wy/heartMode': { unwrapMusicInfo: music => music, seedId: music => music?.meta.songId },
    '@renderer/store/heartMode/likes': {
      canShowLikes: vue.ref(true),
      offline: vue.ref(false),
      likedIds: vue.ref(new Set()),
      cachedLikes: vue.ref(false),
      syncedLikeDetails: vue.ref(),
      loadingLikes: vue.ref(false),
      savingLike: vue.ref(),
      toggleLike: async music => { likes.push(music) },
    },
  })
  let actions
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  scope.run(() => button.setup(props, { expose(value) { actions = value } }))
  assert.equal(actions.disabled.value, false)
  actions.activate()
  props.music = { source: 'kw' }
  assert.equal(actions.disabled.value, true)
  actions.activate()
  assert.deepEqual(likes, [song])
})

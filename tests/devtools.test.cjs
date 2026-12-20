const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const extensionId = 'nhdogjmejiglipccpnnnanhbledajbpd'
const chrome = '150.0.7871.250'
const manifest = JSON.stringify({ devtools_page: 'devtools.html' })

const makeSession = () => {
  const loaded = []
  return {
    extensions: {
      getAllExtensions: () => loaded,
      async loadExtension(extensionPath) {
        const extension = { path: extensionPath, name: 'Vue.js devtools' }
        loaded.push(extension)
        return extension
      },
    },
  }
}

test('损坏缓存及下载失败可重试，两个窗口共用下载并使用新版 Electron 扩展 API', async(t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-devtools-test-'))
  const cache = path.join(dir, 'extensions', extensionId)
  fs.mkdirSync(cache, { recursive: true })
  fs.writeFileSync(path.join(cache, 'manifest.json'), manifest)
  fs.writeFileSync(cache + '.crx', '')
  Object.defineProperty(process.versions, 'chrome', { value: chrome, configurable: true })
  t.after(() => {
    delete process.versions.chrome
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const stub = (id, exports) => {
    const key = require.resolve(id)
    const original = require.cache[key]
    require.cache[key] = { exports, loaded: true }
    t.after(() => {
      if (original) require.cache[key] = original
      else delete require.cache[key]
    })
  }
  const main = makeSession()
  const lyric = makeSession()
  let fetchCount = 0
  let extractCount = 0
  let response = new Response(null, { status: 204 })
  let failExtraction = true
  stub('electron', {
    app: { getPath: () => dir, whenReady: async() => {} },
    net: {
      async fetch(url) {
        fetchCount++
        assert.equal(new URL(url).searchParams.get('prodversion'), chrome)
        return response.clone()
      },
    },
    session: { defaultSession: lyric },
  })
  stub('../src/main/modules/winMain/main.ts', { getMainWindowSession: () => main })
  stub('@tomjs/unzip-crx', async(archive, dest) => {
    extractCount++
    assert.equal(fs.readFileSync(archive).subarray(0, 4).toString(), 'Cr24')
    fs.mkdirSync(dest, { recursive: true })
    fs.writeFileSync(path.join(dest, 'manifest.json'), manifest)
    if (failExtraction) throw new Error('extraction failed')
    fs.writeFileSync(path.join(dest, 'devtools.html'), '<html></html>')
  })
  const { installVueDevTools } = require('../src/main/vueDevTools.ts')

  await assert.rejects(installVueDevTools(), /HTTP 204/)
  response = new Response('invalid')
  await assert.rejects(installVueDevTools(), /did not return a CRX file/)
  response = new Response('Cr24')
  await assert.rejects(installVueDevTools(), /extraction failed/)
  assert.equal(fs.statSync(cache + '.crx').size, 0)
  assert.deepEqual(fs.readdirSync(path.dirname(cache)).sort(), [extensionId, extensionId + '.crx'].sort())
  assert.equal(main.extensions.getAllExtensions().length, 0)
  assert.equal(lyric.extensions.getAllExtensions().length, 0)

  failExtraction = false
  await Promise.all([installVueDevTools(), installVueDevTools()])
  assert.equal(fetchCount, 4)
  assert.equal(extractCount, 2)
  assert.equal(fs.readFileSync(cache + '.crx', 'utf8'), 'Cr24')
  for (const target of [main, lyric]) {
    assert.equal(target.extensions.getAllExtensions().length, 1)
    assert.equal(target.extensions.getAllExtensions()[0].path, cache)
  }
  await installVueDevTools()
  assert.equal(fetchCount, 4)
  assert.equal(main.extensions.getAllExtensions().length, 1)
  assert.equal(lyric.extensions.getAllExtensions().length, 1)
})

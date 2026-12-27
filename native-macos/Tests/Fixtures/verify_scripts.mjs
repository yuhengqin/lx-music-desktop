import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'

// 只执行仓库内已比对清单的合成脚本。无真实网络、DOM 和计时等待。
export async function verifyScripts(dir, cancel) {
  const cases = JSON.parse(readFileSync(join(dir, 'script-scenarios.json')))
  const { routes } = JSON.parse(readFileSync(join(dir, 'http-scenarios.json')))
  for (const { id, expect } of cases) {
    const code = readFileSync(join(dir, 'scripts', id + '.js'), 'utf8')
    const pending = new Map()
    let handler, sources, timeout
    const lx = {
      on(name, fn) {
        assert.equal(name, 'request')
        handler = fn
      },
      send(name, data) {
        assert.equal(name, 'inited')
        assert.equal(sources, undefined)
        sources = data.sources
      },
      request(url, options, callback) {
        assert.equal(new URL(url).origin, 'http://source.example.invalid')
        pending.set(new URL(url).pathname, callback)
      },
    }
    const load = () => runInNewContext(code, { lx, setTimeout(fn, ms) { timeout = ms; fn() } }, { timeout: 1000 })
    if (expect === 'initError') {
      assert.throws(load, /fixture init error/)
      assert.equal(sources, undefined)
      continue
    }
    load()
    for (const key of ['kw', 'kg', 'tx', 'wy', 'mg']) {
      assert.deepEqual([...sources[key].actions], ['musicUrl'])
      assert.deepEqual([...sources[key].qualitys], ['128k'])
    }
    assert.deepEqual([...sources.local.actions], ['musicUrl', 'lyric', 'pic'])
    const invoke = (action = 'musicUrl', id = '6') =>
      handler({ action, source: action === 'musicUrl' ? 'kw' : 'local', info: { id, type: '128k', musicInfo: { songmid: id } } })
    switch (expect) {
      case 'success':
        assert.equal(await invoke(), 'https://media.example.invalid/media.wav?id=6')
        assert.equal((await invoke('lyric')).lyric, '[00:00.00]合成测试')
        assert.equal(await invoke('pic'), 'https://media.example.invalid/cover.png')
        await assert.rejects(invoke('unknown'), /unknown action/)
        break
      case 'timeout':
        await invoke()
        assert.ok(timeout > 20000)
        break
      case 'invalidUrl':
        assert.equal(new URL(await invoke()).protocol, 'file:')
        break
      case 'invalidType':
        assert.equal(typeof await invoke(), 'object')
        break
      case 'cancelPreload': {
        const requests = cancel.requests.map(key => invoke('musicUrl', key))
        assert.equal(pending.size, 0)
        await Promise.resolve()
        assert.equal(pending.size, 2)
        for (const key of cancel.requests) {
          const path = '/source/' + key
          if (key === cancel.afterBothPending) pending.get(path)(new Error('Cancel request'))
          else pending.get(path)(null, {}, routes[path].text)
        }
        const results = await Promise.allSettled(requests)
        assert.equal(results[0].reason.message, 'Cancel request')
        assert.deepEqual(results.slice(1).map(r => new URL(r.value).searchParams.get('id')), cancel.responses)
        break
      }
      case 'probeOnly':
        assert.match(await invoke(), /w=0&d=0$/)
        break
      case 'requiresDOM':
      case 'blocked':
        await assert.rejects(invoke(), { name: 'ReferenceError', message: /^(document|fetch|XMLHttpRequest|WebSocket) is not defined$/ })
        break
      default: assert.fail('未知预期 ' + expect)
    }
  }
  console.log('脚本替身验证通过', cases.length, '项')
}

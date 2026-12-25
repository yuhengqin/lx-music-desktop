const test = require('node:test')
const assert = require('node:assert/strict')
const { getEventListeners } = require('node:events')
const { requestMsg } = require('@renderer/utils/message')
const { PlatformLruCache, runDedupedRequest } = require('@renderer/store/search/platformCache')

const stub = (id, exports) => { require.cache[require.resolve(id)] = { loaded: true, exports } }
const sources = ['kw', 'kg', 'tx', 'wy', 'mg']
const sdk = { sources: sources.map(id => ({ id })) }
for (const id of sources) sdk[id] = { musicSearch: {}, songList: { search() {} } }
stub('@renderer/utils/musicSdk', sdk)
stub('@renderer/utils', { ...require('@common/utils/tools'), deduplicationList: list => list })
global.window = { i18n: { t: key => key } }

for (const [kind, adapter] of [['music', 'musicSearch'], ['songlist', 'songList']]) {
  const { searchWithOutcome, listInfos } = require('@renderer/store/search/' + kind)
  test(kind + ' 聚合和单平台共享缓存，刷新部分失败仅补缺，全部失败保留旧页', async t => {
    t.mock.method(console, 'log', () => {})
    const calls = []
    const failed = new Set()
    let version = 1
    for (const source of sources) {
      sdk[source][adapter].search = async(text, page, limit, { signal }) => {
        assert.ok(signal instanceof AbortSignal)
        calls.push(source)
        if (failed.has(source)) throw new Error('offline')
        const item = { source, id: String(version), name: source + version }
        if (kind === 'music') Object.assign(item, { singer: '歌手', songmid: version, interval: '03:00', types: [], _types: {} })
        return { source, list: [item], total: limit, limit, allPage: 1 }
      }
    }
    const search = (source = 'all', force = false) => searchWithOutcome('共享', 1, source, { force })
    assert.equal((await search()).list.length, 5)
    assert.equal((await search()).list.length, 5)
    assert.equal((await search('wy')).list[0].name, 'wy1')
    assert.deepEqual(calls, sources)
    version++
    failed.add('kg')
    const old = listInfos.all.list
    const pending = search('all', true)
    assert.equal(listInfos.all.list, old)
    assert.deepEqual((await pending).failedSources, ['kg'])
    assert.equal(calls.length, 10)
    failed.clear()
    assert.equal((await search()).status, 'success')
    assert.deepEqual(calls.slice(10), ['kg'])
    assert.equal((await search('wy')).list[0].name, 'wy2')
    const refreshed = listInfos.all.list
    for (const source of sources) failed.add(source)
    assert.equal((await search('all', true)).status, 'failed')
    assert.equal(listInfos.all.list, refreshed)
    assert.equal(listInfos.all.page, 1)
  })
}

test('聚合与单平台并发共享请求，单独取消不影响聚合，异常分页不缓存', async t => {
  t.mock.method(console, 'log', () => {})
  const { searchWithOutcome } = require('@renderer/store/search/music')
  const waiting = Promise.withResolvers()
  const ctrl = new AbortController()
  let calls = 0
  let underlying
  const empty = { list: [], limit: 30, total: 0, allPage: 0 }
  for (const id of sources) sdk[id].musicSearch.search = async() => empty
  sdk.wy.musicSearch.search = async(text, page, limit, { signal }) => {
    underlying = signal
    calls++
    return waiting.promise
  }
  const aggregate = searchWithOutcome('并发', 1, 'all')
  const single = searchWithOutcome('并发', 1, 'wy', { signal: ctrl.signal })
  ctrl.abort()
  assert.equal((await single).status, 'stale')
  assert.equal(calls, 1)
  assert.equal(underlying.aborted, false)
  waiting.resolve(empty)
  assert.equal((await aggregate).status, 'success')
  const search = () => searchWithOutcome('异常', 1, 'wy')
  sdk.wy.musicSearch.search = async() => ({ ...empty, total: NaN })
  assert.equal((await search()).status, 'failed')
  sdk.wy.musicSearch.search = async() => empty
  assert.equal((await search()).status, 'success')
})

test('LRU 命中提升顺序但不延长 TTL，错误不入缓存', t => {
  let now = 100
  t.mock.method(Date, 'now', () => now)
  const cache = new PlatformLruCache(10, 2)
  cache.set('a', 1)
  cache.set('b', 2)
  now += 5
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  cache.set('c', undefined)
  cache.set('c', new Error('bad'))
  assert.equal(cache.get('b'), undefined)
  now += 5
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('c'), 3)
  cache.clear()
  assert.equal(cache.get('c'), undefined)
})

test('强制刷新独立请求，旧请求迟到不能覆盖新缓存', async() => {
  const cache = new PlatformLruCache(1000, 2)
  const old = Promise.withResolvers()
  const first = runDedupedRequest('force', () => old.promise, { cache })
  assert.equal(await runDedupedRequest('force', async() => 2, { cache, force: true }), 2)
  old.resolve(1)
  assert.equal(await first, 1)
  assert.equal(cache.get('force'), 2)
})

test('共享请求最后一个消费者取消后才中止底层', async() => {
  for (const cancelBoth of [false, true]) {
    const task = Promise.withResolvers()
    let underlying
    const load = signal => {
      assert.equal(underlying, undefined)
      underlying = signal
      return task.promise
    }
    const a = new AbortController()
    const b = new AbortController()
    const first = runDedupedRequest('shared', load, { signal: a.signal })
    const second = runDedupedRequest('shared', load, { signal: b.signal })
    a.abort()
    await assert.rejects(first, { message: requestMsg.cancelRequest })
    assert.equal(underlying.aborted, false)
    if (cancelBoth) {
      b.abort()
      await assert.rejects(second, { message: requestMsg.cancelRequest })
      assert.equal(underlying.aborted, true)
    } else {
      task.resolve(7)
      assert.equal(await second, 7)
    }
    assert.equal(getEventListeners(b.signal, 'abort').length, 0)
  }
})

test('总预算到期中止无响应请求，瞬时错误最多重试一次，取消和限流不重试', async() => {
  let underlying
  await assert.rejects(runDedupedRequest('timeout', signal => {
    underlying = signal
    return new Promise(() => {})
  }, { timeoutMs: 10 }), { message: requestMsg.timeout })
  assert.equal(underlying.aborted, true)
  for (const [error, expected] of [
    [Object.assign(new Error(), { code: 'ECONNRESET' }), 2],
    [new Error(requestMsg.cancelRequest), 1],
    [{ statusCode: 429 }, 1],
    [{ statusCode: 503, headers: { 'retry-after': '60' } }, 1],
  ]) {
    let calls = 0
    await assert.rejects(runDedupedRequest('retry', async() => {
      calls++
      throw error
    }), e => e === error)
    assert.equal(calls, expected)
  }
})

stub('@renderer/store', { proxy: {} })
stub('@renderer/utils/env', { debugRequest: false })
stub('@renderer/utils/musicSdk/options', {})
const needle = { needleRequest() {} }
stub('@common/utils/needleRequest', needle)
const request = require('@renderer/utils/request')

test('httpFetch 提前取消不发请求，进行中取消调用 abort，完成后移除监听', async t => {
  t.mock.method(console, 'log', () => {})
  let aborted = 0
  const send = t.mock.method(needle, 'needleRequest', (method, url, data, options, callback) => {
    assert.ok(!('signal' in options))
    if (url === 'ok') queueMicrotask(() => callback(null, { raw: Buffer.from('{}') }))
    return { abort() { aborted++ } }
  })
  const ctrl = new AbortController()
  const { signal } = ctrl
  await request.httpFetch('ok', { signal }).promise
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  const pending = request.httpFetch('pending', { signal })
  ctrl.abort()
  await assert.rejects(pending.promise, { message: requestMsg.cancelRequest })
  assert.equal(aborted, 1)
  const cancelled = request.httpFetch('cancelled', { signal })
  cancelled.cancelHttp()
  await assert.rejects(cancelled.promise, { message: requestMsg.cancelRequest })
  assert.equal(send.mock.callCount(), 2)
})

test('网易云取消后不补查，红心仍只发独立云搜索并保留限流等待', async t => {
  const wy = require('@renderer/utils/musicSdk/wy/musicSearch').default
  const ctrl = new AbortController()
  const send = t.mock.method(request, 'httpFetch', (url, { signal }) => {
    if (signal) {
      assert.equal(signal, ctrl.signal)
      ctrl.abort()
      return { promise: Promise.resolve({ body: { code: 200, data: { resources: [] } } }) }
    }
    return { promise: Promise.resolve({ statusCode: 429, headers: { 'retry-after': '120' } }) }
  })
  await assert.rejects(wy.search('测试', 1, 30, { signal: ctrl.signal }), { message: requestMsg.cancelRequest })
  assert.equal(send.mock.callCount(), 1)
  assert.deepEqual(await wy.searchForLike('测试'), { retryAfterMs: 120000 })
  assert.equal(send.mock.callCount(), 2)
})

test('咪咕取消立即停止，网易云补查沿用同一个信号', async t => {
  const { createHttpFetch } = require('@renderer/utils/musicSdk/mg/utils')
  const wy = require('@renderer/utils/musicSdk/wy/musicSearch').default
  const ctrl = new AbortController()
  const send = t.mock.method(request, 'httpFetch', () => ({ promise: Promise.reject(new Error(requestMsg.cancelRequest)) }))
  await assert.rejects(createHttpFetch('mg', {}), { message: requestMsg.cancelRequest })
  assert.equal(send.mock.callCount(), 1)
  const bodies = [{ code: 200, data: { resources: [] } }, { code: 200, result: { songCount: 0 } }]
  send.mock.mockImplementation((url, options) => {
    assert.equal(options.signal, ctrl.signal)
    return { promise: Promise.resolve({ body: bodies.shift() }) }
  })
  assert.deepEqual((await wy.search('空', 1, 30, { signal: ctrl.signal })).list, [])
  assert.equal(bodies.length, 0)
})

stub('@renderer/utils/musicSdk/kg/vendors/infSign.min', () => {})
stub('@renderer/utils/musicSdk/kw/util', { wbdCrypto: { buildParam: () => '', decodeData: body => body } })
for (const source of sources) {
  test(source + ' 搜索、歌单和排行榜错误响应不递归重试，逐层传递信号', async t => {
    const load = name => require('@renderer/utils/musicSdk/' + source + '/' + name).default
    const music = load('musicSearch')
    const lists = load('songList')
    const board = load('leaderboard')
    if (source === 'tx') board.periods[4] = { period: '1' }
    const send = t.mock.method(request, 'httpFetch', () => ({
      promise: Promise.resolve({ statusCode: 429, body: { code: 429, errcode: 429, TOTAL: '1', SHOW: '0' } }),
    }))
    for (const options of [undefined, { signal: new AbortController().signal }]) {
      for (const run of [
        () => music.search('测试', 1, 30, options),
        () => lists.search('测试', 1, 15, options),
        () => board.getList('4', 1, options),
      ]) {
        send.mock.resetCalls()
        await assert.rejects(run())
        assert.equal(send.mock.callCount(), 1)
        assert.equal(send.mock.calls[0].arguments[1]?.signal, options?.signal)
      }
      for (const [run, count] of [
        [() => lists.getList('new', '1', 1, options), source === 'kg' ? 2 : 1],
        [() => lists.getListDetail(source === 'kg' ? 'id_1' : '1', 1, options), source === 'mg' ? 2 : 1],
      ]) {
        send.mock.resetCalls()
        await assert.rejects(run())
        assert.equal(send.mock.callCount(), count)
        for (const call of send.mock.calls) assert.equal(call.arguments[1]?.signal, options?.signal)
      }
    }
  })
}

for (const statusCode of [400, 502]) {
  test('咪咕详情部分失败，在重试和结束前中止未完成的并发请求 ' + statusCode, async t => {
    const lists = require('@renderer/utils/musicSdk/mg/songList').default
    const events = []
    t.mock.method(lists, 'getListDetailList', async() => {
      events.push('request')
      throw Object.assign(new Error('failed'), { statusCode })
    })
    t.mock.method(lists, 'getListDetailInfo', (id, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        events.push('abort')
        reject(signal.reason)
      }, { once: true })
    }))
    await assert.rejects(runDedupedRequest('mg-detail', signal =>
      lists.getListDetail('123', 1, { signal })), /failed/)
    assert.deepEqual(events, statusCode === 502 ? ['request', 'abort', 'request', 'abort'] : ['request', 'abort'])
  })
}

for (const source of ['kw', 'tx']) {
  test(source + ' 原始歌曲列表缺失不写入缓存，合法空页可复用', async t => {
    t.mock.method(console, 'log', () => {})
    const { searchWithOutcome, listInfos } = require('@renderer/store/search/music')
    sdk[source].musicSearch = require('@renderer/utils/musicSdk/' + source + '/musicSearch').default
    let body
    const send = t.mock.method(request, 'httpFetch', () => ({ promise: Promise.resolve({ statusCode: 200, body }) }))
    const response = (total, list) => source === 'kw'
      ? { TOTAL: String(total), SHOW: total ? '1' : '0', abslist: list }
      : { code: 0, req: { code: 0, data: { body: { song: { list } }, meta: { sum: total } } } }
    const search = (page = 1) => searchWithOutcome('缺列表', page, source)
    for (const list of [undefined, null, {}, [], '']) {
      body = response(12, list)
      assert.equal((await search()).status, 'failed')
      assert.equal(listInfos[source].noItemLabel, 'list__load_failed')
    }
    body = response(0)
    assert.deepEqual(await search(), { status: 'success', list: [] })
    assert.equal(listInfos[source].noItemLabel, 'no_item')
    await search()
    body = response(12)
    if (source === 'kw') body.SHOW = '0'
    assert.deepEqual(await search(2), { status: 'success', list: [] })
    await search(2)
    assert.equal(send.mock.callCount(), 7)
  })
}

for (const source of sources) {
  test(source + ' 真实读取适配器的 HTTP 网关错误交由总预算处理，限流不重试', async t => {
    const load = name => require('@renderer/utils/musicSdk/' + source + '/' + name).default
    const board = load('leaderboard')
    if (source === 'tx') board.periods[4] = { period: '1' }
    let response
    const send = t.mock.method(request, 'httpFetch', () => ({ promise: Promise.resolve(response) }))
    for (const [run, statusCode] of [
      [signal => load('musicSearch').search('测试', 1, 30, { signal }), 502],
      [signal => load('songList').search('测试', 1, 15, { signal }), 503],
      [signal => board.getList('4', 1, { signal }), 504],
    ]) {
      for (const headers of [{}, { 'retry-after': '60' }]) {
        response = { statusCode, headers, body: 'error' }
        send.mock.resetCalls()
        await assert.rejects(runDedupedRequest('gateway', run), { statusCode })
        assert.equal(send.mock.callCount(), headers['retry-after'] ? 1 : 2)
      }
    }
  })
}

test('网关失败后可恢复，第二次沿用首次截止时间，取消不再请求', async t => {
  const search = require('@renderer/utils/musicSdk/kw/musicSearch').default
  const run = signal => search.search('测试', 1, 30, { signal })
  const responses = []
  const gateway = { statusCode: 503, body: 'busy' }
  const send = t.mock.method(request, 'httpFetch', () => ({ promise: Promise.resolve(responses.shift()) }))
  responses.push(gateway, { statusCode: 200, body: { TOTAL: '0' } })
  assert.deepEqual((await runDedupedRequest('recovered', run)).list, [])
  assert.equal(send.mock.callCount(), 2)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const first = Promise.withResolvers()
  responses.push(first.promise, new Promise(() => {}))
  const pending = runDedupedRequest('budget', run, { timeoutMs: 50 })
  t.mock.timers.tick(40)
  first.resolve(gateway)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(send.mock.callCount(), 4)
  t.mock.timers.tick(10)
  await assert.rejects(pending, { message: requestMsg.timeout })
  assert.equal(send.mock.calls[3].arguments[1].signal.aborted, true)
  const controller = new AbortController()
  responses.push(gateway)
  const cancelled = runDedupedRequest('cancel-gateway', run, { signal: controller.signal })
  controller.abort()
  await assert.rejects(cancelled, { message: requestMsg.cancelRequest })
  assert.equal(send.mock.callCount(), 5)
})

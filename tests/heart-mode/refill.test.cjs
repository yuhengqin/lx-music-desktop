const test = require('node:test')
const assert = require('node:assert/strict')
const { createQueue, refill, consumeNext, cancelRefill } = require('@renderer/core/player/heartQueue')
test('剩余 10 与 9，合并、两轮去重及换批失败保留队列', async() => {
  const s = createQueue({ id: '1' }, Array.from({ length: 10 }, (_, i) => ({ id: String(i + 2) })), {}, true)
  const ids = []
  const fetch = async id => { ids.push(id); return { tracks: [{ id: '4' }] } }
  await refill(s, fetch)
  assert.equal(ids.length, 0)
  s.history.push(consumeNext(s).track)
  s.historyIndex++
  await Promise.all([refill(s, fetch), refill(s, fetch)])
  assert.deepEqual(ids, ['1', '2'])
  assert.equal(s.status, 'exhausted')
  const old = s.queue
  await refill(s, async() => ({ error: 'network', tracks: [] }), true)
  assert.equal(s.error, 'network')
  assert.equal(s.queue, old)
  await refill(s, async() => ({ tracks: [{ id: '12' }] }), true)
  assert.deepEqual(s.queue, [{ id: '12' }])
  assert.equal(s.status, 'active')
})
test('换批及退出令在途结果失效', async() => {
  const s = createQueue({ id: '1' }, [], {}, true)
  let finish
  const fetch = () => new Promise(resolve => { finish = resolve })
  const old = refill(s, fetch)
  await refill(s, async() => ({ tracks: [{ id: '8' }] }), true)
  finish({ tracks: [{ id: '7' }] })
  await old
  const next = refill(s, fetch)
  cancelRefill(s)
  finish({ tracks: [{ id: '6' }] })
  await next
  assert.deepEqual(s.queue, [{ id: '8' }])
})
test('第一轮重复、第二轮有新增时清除旧错误，不递归补充', async() => {
  const s = createQueue({ id: '1' }, [], {}, true)
  s.history.push({ id: '5' })
  s.historyIndex++
  s.seen.add('5')
  await refill(s, async id => id === '1' ? { tracks: [], error: 'noNew' } : { tracks: [{ id: '6' }] })
  assert.equal(s.error, null)
  assert.deepEqual(s.queue, [{ id: '6' }])
})
test('按有效待播数触发补充，第二次只用仍可播的历史，失败保留原队列', async() => {
  const queue = Array.from({ length: 11 }, (_, i) => ({ id: String(i + 4) }))
  const s = createQueue({ id: '1' }, queue, {}, true)
  s.history.push({ id: '2' }, { id: '3' })
  s.historyIndex = 2
  const blocked = new Set(['3', '14'])
  const allowed = t => !blocked.has(t.id)
  const calls = []
  const fetch = async id => { calls.push(id); return { tracks: [{ id: '4' }] } }
  await refill(s, fetch, false, allowed)
  assert.deepEqual(calls, [])
  blocked.add('13')
  await refill(s, fetch, false, allowed)
  assert.deepEqual(calls, ['1', '2'])
  assert.equal(s.status, 'exhausted')
  await refill(s, async() => ({ tracks: [{ id: '3' }] }), true, allowed)
  assert.equal(s.queue, queue)
})
test('歌单刷新已重试时不追加第三次，第二次推荐也不能再重试', async() => {
  for (const retried of [true, false]) {
    const s = createQueue({ id: '1' }, [], {}, true)
    s.history.push({ id: '2' })
    s.historyIndex++
    const calls = []
    await refill(s, async(id, seen, lastAttempt) => {
      calls.push([id, lastAttempt])
      return { tracks: [], error: 'empty', retried }
    })
    assert.deepEqual(calls, retried ? [['1', false]] : [['1', false], ['2', true]])
    assert.equal(s.status, 'exhausted')
  }
})

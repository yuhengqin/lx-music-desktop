const test = require('node:test')
const assert = require('node:assert/strict')
const { createQueue, peekNext, previous, consumeNext, commitPlaying, failed } = require('@renderer/core/player/heartQueue')
const seed = { id: '1' }
test('当前种子、预览、失败回退、跳过及成功事件幂等', () => {
  const s = createQueue(seed, [2, 3, 4, 5].map(id => ({ id: String(id) })), {}, true)
  for (let i = 0; i < 3; i++) assert.equal(peekNext(s).id, '2')
  assert.equal(previous(s, false), null)
  s.pending = { ...consumeNext(s), attempt: 1 }
  commitPlaying(s, 1)
  s.pending = { ...consumeNext(s), attempt: 2 }
  commitPlaying(s, 1)
  assert.equal(previous(s, false).track.id, '2')
  assert.equal(s.history.length, 2)
  s.pending = { ...consumeNext(s, undefined, s.queue.at(-1)), attempt: 3 }
  commitPlaying(s, 3)
  commitPlaying(s, 3)
  assert.deepEqual(s.history.map(t => t.id), ['1', '2', '5'])
  assert.equal(s.queue.length, 0)
  s.pending = { ...previous(s, false), attempt: 4 }
  commitPlaying(s, 4)
  assert.equal(previous(s, true).track.id, '2')
  assert.equal(peekNext(s).id, '5')
  assert.equal(s.history.length, 3)
})
test('新种子在成功前不写历史，重复错误不重复计数', () => {
  const s = createQueue(seed, [], {}, false)
  s.pending = { track: seed, attempt: 3, isSeed: true }
  assert.equal(failed(s, 3), true)
  assert.equal(failed(s, 3), false)
  assert.equal(s.failures, 1)
  assert.equal(s.history.length, 0)
  assert.equal(previous(s, false), null)
  s.pending.attempt = 4
  commitPlaying(s, 3)
  commitPlaying(s, 4)
  assert.deepEqual(s.history, [seed])
})
test('回退跳过新增的不喜欢规则，插播与待播从当前历史开始，起点不越界', () => {
  const s = createQueue(seed, [], {}, true)
  s.history.push({ id: '2' }, { id: '3' })
  s.historyIndex = 2
  const allowed = t => t.id !== '2'
  assert.deepEqual(previous(s, false, allowed), { track: seed, historyIndex: 0 })
  assert.equal(previous(s, true, allowed).historyIndex, 2)
  s.pending = { track: { id: '4' }, attempt: 4 }
  assert.equal(previous(s, false, t => t === seed).historyIndex, 0)
  assert.equal(previous(s, true, () => false), null)
  assert.equal(s.historyIndex, 2)
  s.pending = null
  s.historyIndex = 1
  assert.equal(previous(s, false, t => t !== seed), null)
})

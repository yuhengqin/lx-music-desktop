const test = require('node:test')
const assert = require('node:assert/strict')
const { createNavigationHistoryTracker } = require('@renderer/utils/navigationHistory')
const {
  saveVisitState, consumeVisitState, clearVisitScopeAt, clearVisitStateAt, clearVisitStateFrom, clearAllVisitState,
} = require('@renderer/utils/visitState')

const state = (position, { back = null, forward = null } = {}) => ({ position, back, forward })

test('从首个具名页面起算，启动替换不产生可返回步骤', () => {
  const history = createNavigationHistoryTracker()
  history.beforeNavigation(state(0))
  assert.equal(history.afterNavigation(state(0), false).kind, 'ignore')
  history.beforeNavigation(state(0))
  const start = history.afterNavigation(state(0), true)
  assert.deepEqual([start.kind, start.canGoBack, start.canGoForward], ['start', false, false])
  assert.equal(history.getStartPosition(), 0)
})

test('push 后可后退，回到起点禁用后退，前进只在本轮边界内可用', () => {
  const history = createNavigationHistoryTracker()
  history.beforeNavigation(state(0))
  history.afterNavigation(state(0), true)
  history.beforeNavigation(state(0))
  let result = history.afterNavigation(state(1, { back: '/leaderboard' }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['push', true, false])

  history.beforeNavigation(state(1))
  result = history.afterNavigation(state(2, { back: '/search', forward: null }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['push', true, false])

  // 原生后退时 beforeEach 已经能读到目标条目的位置。
  history.beforeNavigation(state(1))
  result = history.afterNavigation(state(1, { back: '/leaderboard', forward: '/search' }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['back', true, true])

  history.beforeNavigation(state(0))
  result = history.afterNavigation(state(0, { back: null, forward: '/search' }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['back', false, true])

  history.beforeNavigation(state(1))
  result = history.afterNavigation(state(1, { back: '/leaderboard', forward: '/search' }), true)
  assert.deepEqual([result.kind, result.canGoForward], ['forward', true])

  history.beforeNavigation(state(2))
  result = history.afterNavigation(state(2, { back: '/search', forward: null }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['forward', true, false])
})

test('后退后 replace 保留前进路径，新 push 即使复用位置编号也失效', () => {
  const history = createNavigationHistoryTracker()
  history.beforeNavigation(state(0)); history.afterNavigation(state(0), true)
  history.beforeNavigation(state(0)); history.afterNavigation(state(1, { back: '/a' }), true)
  history.beforeNavigation(state(1)); history.afterNavigation(state(2, { back: '/b' }), true)
  history.beforeNavigation(state(1)); history.afterNavigation(state(1, { back: '/a', forward: '/c' }), true)

  history.beforeNavigation(state(1))
  let result = history.afterNavigation(state(1, { back: '/a', forward: '/c' }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['replace', true, true])

  // 从位置 1 新 push 到被复用的位置 2：beforeEach 仍指向来源 1，因此不是 forward。
  history.beforeNavigation(state(1))
  result = history.afterNavigation(state(2, { back: '/b', forward: null }), true)
  assert.deepEqual([result.kind, result.canGoBack, result.canGoForward], ['push', true, false])
})

test('守卫重定向以最终落地的页面为准，popstate 后的重定向按新 push 处理', () => {
  const history = createNavigationHistoryTracker()
  history.beforeNavigation(state(5)); history.afterNavigation(state(5), true)
  history.beforeNavigation(state(5)); history.afterNavigation(state(6, { back: '/a' }), true)
  // 后退到 5，守卫重定向又 push 到 6。
  history.beforeNavigation(state(5))
  const result = history.afterNavigation(state(6, { back: '/x', forward: null }), true)
  assert.deepEqual([result.kind, result.position, result.canGoBack, result.canGoForward], ['push', 6, true, false])
})

test('失败与占位导航不改变当前边界', () => {
  const history = createNavigationHistoryTracker()
  history.beforeNavigation(state(0)); history.afterNavigation(state(0), true)
  history.beforeNavigation(state(0)); history.afterNavigation(state(1, { back: '/a' }), true)
  history.beforeNavigation(state(1)); history.afterNavigation(state(1), false)
  history.beforeNavigation(state(1)); history.afterNavigation(state(1, { back: '/a' }), true)
  const result = history.afterNavigation(null, true)
  assert.equal(result.kind, 'ignore')
  assert.equal(history.getCurrentPosition(), 1)
})

test('页面暂存按历史位置隔离，同 fullPath 的两次访问分别恢复', () => {
  clearAllVisitState()
  const scopeA = Symbol('list-scroll')
  const scopeB = Symbol('tab')
  saveVisitState(scopeA, 3, '/list?id=a', 120)
  saveVisitState(scopeA, 7, '/list?id=a', 360)
  assert.equal(consumeVisitState(scopeA, 7, '/list?id=a'), 360)
  assert.equal(consumeVisitState(scopeA, 3, '/list?id=a'), 120)
  assert.equal(consumeVisitState(scopeA, 3, '/list?id=a'), undefined)

  saveVisitState(scopeA, 3, '/list?id=a', 10)
  saveVisitState(scopeB, 3, '/list?id=a', 'paused')
  assert.equal(consumeVisitState(scopeB, 3, '/list?id=a'), 'paused')
  // fullPath 不匹配的旧记录不还原
  assert.equal(consumeVisitState(scopeA, 3, '/list?id=b'), undefined)

  saveVisitState(scopeA, 4, '/a', 1)
  saveVisitState(scopeA, 5, '/b', 2)
  saveVisitState(scopeA, 6, '/c', 3)
  clearVisitStateAt(4)
  assert.equal(consumeVisitState(scopeA, 4, '/a'), undefined)
  clearVisitStateFrom(5)
  assert.equal(consumeVisitState(scopeA, 5, '/b'), undefined)
  assert.equal(consumeVisitState(scopeA, 6, '/c'), undefined)
  assert.equal(consumeVisitState(scopeA, 5, '/b'), undefined)

  saveVisitState(scopeA, 2, '/d', 4)
  saveVisitState(scopeB, 2, '/d', 5)
  clearVisitScopeAt(scopeA, 2)
  assert.equal(consumeVisitState(scopeA, 2, '/d'), undefined)
  assert.equal(consumeVisitState(scopeB, 2, '/d'), 5)
  clearAllVisitState()
})

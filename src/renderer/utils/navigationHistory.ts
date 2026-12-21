// Vue Router 的历史状态跟踪器。只读相邻记录与本次运行的边界，不另建导航栈。
// 拆分出来便于在没有 window 的环境里验证历史边界规则。

export interface HistoryStateLike {
  position?: unknown
  back?: unknown
  forward?: unknown
}

export type NavigationKind = 'start' | 'push' | 'replace' | 'back' | 'forward' | 'ignore'

export interface NavigationUpdate {
  kind: NavigationKind
  position: number | null
  canGoBack: boolean
  canGoForward: boolean
}

const readPosition = (state: HistoryStateLike | null | undefined): number | null => {
  const position = state?.position
  return typeof position === 'number' && Number.isInteger(position) ? position : null
}

export const createNavigationHistoryTracker = () => {
  let startPosition: number | null = null
  let currentPosition: number | null = null
  let farthestPosition: number | null = null
  let positionBeforeNavigation: number | null = null
  let canGoBack = false
  let canGoForward = false

  const availability = (): Pick<NavigationUpdate, 'position' | 'canGoBack' | 'canGoForward'> => ({
    position: currentPosition,
    canGoBack,
    canGoForward,
  })

  return {
    getCurrentPosition: () => currentPosition,
    getStartPosition: () => startPosition,
    /** 在 beforeEach 中调用：此时历史条目尚未推进，记录的是来源条目位置。 */
    beforeNavigation(state: HistoryStateLike | null | undefined) {
      positionBeforeNavigation = readPosition(state)
    },
    /** 在成功导航的 afterEach 中调用；具名路由表示已经离开占位页。 */
    afterNavigation(state: HistoryStateLike | null | undefined, named: boolean): NavigationUpdate {
      const position = readPosition(state)
      if (!named || position == null) return { kind: 'ignore', ...availability() }

      if (currentPosition == null || startPosition == null || farthestPosition == null) {
        startPosition = currentPosition = farthestPosition = position
        canGoBack = false
        canGoForward = false
        return { kind: 'start', ...availability() }
      }

      let kind: NavigationKind
      // beforeEach 读到的仍是来源条目位置；原生前进后退在 beforeEach 时 history.state 已指向目标条目。
      if (positionBeforeNavigation === position) {
        kind = position < currentPosition ? 'back' : position > currentPosition ? 'forward' : 'replace'
      } else {
        kind = 'push'
      }

      if (kind === 'push' || (farthestPosition != null && position > farthestPosition)) {
        farthestPosition = position
      }
      currentPosition = position
      canGoBack = position > startPosition && typeof state?.back === 'string' && state.back.length > 0
      canGoForward = position < farthestPosition && typeof state?.forward === 'string' && state.forward.length > 0
      positionBeforeNavigation = null
      return { kind, ...availability() }
    },
  }
}

export type NavigationHistoryTracker = ReturnType<typeof createNavigationHistoryTracker>

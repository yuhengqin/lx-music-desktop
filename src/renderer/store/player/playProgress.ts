import { commitPlayInfo, savePlayInfo } from '@renderer/utils/ipc'
import { reactive } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'

// 普通播放进度合并写入。主动清空时立即删除恢复记录，旧定时器不能再写回上一首。
let pending: LX.Player.SavedPlayInfo | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let dirty = false
let cleared = false

const cancelTimer = () => {
  clearTimeout(timer)
  timer = undefined
}

const resetPending = () => {
  dirty = false
  pending = null
}

export const savePlayProgress = (info: LX.Player.SavedPlayInfo | null) => {
  cleared = info == null
  pending = info
  if (!info || typeof commitPlayInfo !== 'function') {
    cancelTimer()
    resetPending()
    savePlayInfo(info)
    return
  }
  dirty = true
  timer ??= setTimeout(() => {
    timer = undefined
    if (pending) savePlayInfo(pending)
    resetPending()
  }, 2000)
}

export const flushPlayProgress = async(): Promise<boolean> => {
  if (!dirty) return true
  cancelTimer()
  const info = pending
  try {
    if (!await commitPlayInfo(info)) return false
    if (pending === info) resetPending()
    // 等待期间可能主动清空过记录，退出前也要确认这次清空。
    if (cleared) return await commitPlayInfo(null)
    return true
  } catch (err) {
    console.error('退出前提交播放进度失败', err)
    return false
  }
}

export const playProgress = reactive({
  nowPlayTime: 0,
  maxPlayTime: 0,
  progress: 0,
  nowPlayTimeStr: '00:00',
  maxPlayTimeStr: '00:00',
})

export const setNowPlayTime = (time: number) => {
  playProgress.nowPlayTime = time
  playProgress.nowPlayTimeStr = formatPlayTime2(time)
  playProgress.progress = playProgress.maxPlayTime ? time / playProgress.maxPlayTime : 0
}

export const setMaxplayTime = (time: number) => {
  playProgress.maxPlayTime = time
  playProgress.maxPlayTimeStr = formatPlayTime2(time)
  playProgress.progress = time ? playProgress.nowPlayTime / time : 0
}

export const setProgress = (currentTime: number, totalTime: number) => {
  setMaxplayTime(totalTime)
  setNowPlayTime(currentTime)
}

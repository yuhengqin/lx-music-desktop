import { commitPlayInfo, savePlayInfo } from '@renderer/utils/ipc'
import { reactive } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'

// 普通播放进度合并写入。主动清空时立即删除恢复记录，旧定时器不能再写回上一首。
// undefined 表示已提交，null 表示需要确认已清空。
let pending: LX.Player.SavedPlayInfo | null | undefined
let timer: ReturnType<typeof setTimeout> | undefined

const cancelTimer = () => {
  clearTimeout(timer)
  timer = undefined
}

export const savePlayProgress = (info: LX.Player.SavedPlayInfo | null) => {
  pending = info
  if (!info || typeof commitPlayInfo !== 'function') {
    cancelTimer()
    savePlayInfo(info)
    return
  }
  timer ??= setTimeout(() => {
    timer = undefined
    if (pending) savePlayInfo(pending)
    pending = undefined
  }, 2000)
}

export const flushPlayProgress = async(): Promise<boolean> => {
  try {
    // 等待 IPC 时仍可能切歌、更新进度或清空。只确认实际提交的那份快照。
    while (pending !== undefined) {
      cancelTimer()
      const snapshot = pending
      if (!await commitPlayInfo(snapshot)) return false
      if (pending === snapshot) pending = undefined
    }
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

import { commitPlayInfo, savePlayInfo } from '@renderer/utils/ipc'
import { flushTempWrites, tempWriteRevision } from '@renderer/store/list/action'
import { reactive } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'

// 普通播放进度合并写入。主动清空时立即删除恢复记录，旧定时器不能再写回上一首。
// 定时发送不代表写盘完成。保留快照直到退出提交得到确认，null 表示需要确认已清空。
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
  }, 2000)
}

const commitPending = async(snapshot: typeof pending) => {
  if (snapshot === undefined) return true
  cancelTimer()
  if (!await commitPlayInfo(snapshot)) return false
  if (pending === snapshot) pending = undefined
  return true
}

export const flushPlayProgress = async(heart?: Promise<boolean>): Promise<boolean> => {
  let ok = true
  let checkedRevision: number | undefined
  for (;;) {
    const snapshot = pending
    // 心动写盘期间，普通进度和临时队列都可能变化，甚至一次恢复已经失败并结束。
    const writing = checkedRevision === tempWriteRevision ? true : flushTempWrites()
    checkedRevision = tempWriteRevision
    const results = await Promise.allSettled([writing, commitPending(snapshot), heart ?? true])
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('退出前提交播放进度失败', result.reason)
        ok = false
      } else if (!result.value) ok = false
    }
    // 队列失败仍要提交等待期间的新进度。失败的同一快照留给下次退出，不在这里循环重试。
    if (checkedRevision === tempWriteRevision && (pending === undefined || pending === snapshot)) return ok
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

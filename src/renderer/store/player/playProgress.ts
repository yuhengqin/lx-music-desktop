import { throttle } from '@common/utils'
import { savePlayInfo } from '@renderer/utils/ipc'
import { reactive } from '@common/utils/vueTools'
import { formatPlayTime2 } from '@common/utils/common'

// 普通播放进度合并写入。主动清空时立即删除恢复记录，旧定时器不能再写回上一首。
let pending: LX.Player.SavedPlayInfo | null = null
const flushProgress = throttle(() => {
  if (pending) savePlayInfo(pending)
  pending = null
}, 2000)

export const savePlayProgress = (info: LX.Player.SavedPlayInfo | null) => {
  pending = info
  if (info) flushProgress()
  else savePlayInfo(null)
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

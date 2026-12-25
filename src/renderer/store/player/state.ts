import { computed, reactive, shallowReactive, ref } from '@common/utils/vueTools'

export interface PlayerMusicInfo {
  id: string | null
  pic: string | null
  lrc: string | null
  tlrc: string | null
  rlrc: string | null
  lxlrc: string | null
  rawlrc: string | null
  // url: string | null
  name: string
  singer: string
  album: string
}

export const musicInfo = window.lxData.musicInfo = reactive<PlayerMusicInfo>({
  id: null,
  pic: null,
  lrc: null,
  tlrc: null,
  rlrc: null,
  lxlrc: null,
  rawlrc: null,
  // url: null,
  name: '',
  singer: '',
  album: '',
})

export const isPlay = ref(false)

export const status = window.lxData.status = ref('')

export const statusText = ref('')

export const isShowPlayerDetail = ref(false)

export const isShowPlayComment = ref(false)

export const isShowLrcSelectContent = ref(false)

export const playMusicInfo = shallowReactive<{
  /**
   * 当前播放歌曲的列表 id
   */
  musicInfo: LX.Player.PlayMusicInfo['musicInfo'] | null
  /**
   * 当前播放歌曲的列表 id
   */
  listId: LX.Player.PlayMusicInfo['listId'] | null
  /**
   * 是否属于 “稍后播放”
   */
  playSource: LX.Player.PlaySource
  isTempPlay: boolean
}>({
  listId: null,
  musicInfo: null,
  playSource: 'list',
  isTempPlay: false,
})
export const playInfo = shallowReactive<LX.Player.PlayInfo>({
  playIndex: -1,
  playerListId: null,
  playerPlayIndex: -1,
})


export const playedList = window.lxData.playedList = shallowReactive<LX.Player.PlayMusicInfo[]>([])

export const tempPlayList = shallowReactive<LX.Player.PlayMusicInfo[]>([])

window.lxData.playInfo = playInfo
window.lxData.playMusicInfo = playMusicInfo

export const isVirtualPlay = (info: Pick<LX.Player.PlayMusicInfo, 'isTempPlay' | 'playSource'>) =>
  info.isTempPlay || info.playSource === 'heart'

export const attempts = { current: 0, played: -1 }

export const MAX_FAULT_REFRESHES = 2

// stalledAt 只用于判断原连接是否恢复，restorePlayTime 留给替换后的资源。
export const recovery = shallowReactive({
  buffering: false,
  paused: false,
  stalledAt: null as number | null,
  restorePlayTime: null as number | null,
  refreshes: 0,
})

// waiting 暂停歌词和进度，但用户仍可中断缓冲及随后的换源。
export const canPause = computed(() => isPlay.value || recovery.buffering)

// 取源、加载、缓冲、最终跳过互斥。即使同一次尝试切换了阶段，旧回调也不能推进。
let recoveryTimer: NodeJS.Timeout | null = null
export const clearRecoveryTimer = () => {
  if (recoveryTimer != null) clearTimeout(recoveryTimer)
  recoveryTimer = null
}

export const scheduleRecovery = (delay: number, run: () => void) => {
  clearRecoveryTimer()
  const attempt = attempts.current
  const timer = setTimeout(() => {
    if (timer !== recoveryTimer) return
    recoveryTimer = null
    if (attempt !== attempts.current || recovery.paused || window.lx.isPlayedStop) return
    run()
  }, delay)
  recoveryTimer = timer
}

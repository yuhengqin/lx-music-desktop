import { useRouter } from '@common/utils/vueRouter'
import { submitSearchQuery } from '@renderer/utils/searchNavigation'
import { parseUrlParams } from '@common/utils/common'
import { defaultList, loveList, userLists } from '@renderer/store/list/state'
import usePlaySonglist from './compositions/usePlaySonglist'
import { playStoredTrack } from '@renderer/core/player'

const useInitEnvParamSearch = () => {
  const router = useRouter()

  return (search?: string) => {
    if (search == null) return
    setTimeout(() => {
      void submitSearchQuery(router, { text: search }, { replace: true })
    }, 1000)
  }
}
const useInitEnvParamPlay = () => {
  // const setPlayList = useCommit('player', 'setList')

  const playSongListDetail = usePlaySonglist()

  return async(playStr?: string) => {
    if (playStr == null || typeof playStr != 'string') return
    // -play="source=kw&link=链接、ID"
    // -play="source=myList&name=名字"
    // -play="source=myList&name=名字&index=位置"
    const params = parseUrlParams(playStr)
    if (params.type != 'songList') return
    switch (params.source) {
      case 'myList':
        if (params.name != null) {
          let targetList
          const lists = [defaultList, loveList, ...userLists]
          for (const list of lists) {
            if (list.name === params.name) {
              targetList = list
              break
            }
          }
          if (!targetList) return

          const index = Math.max(1, parseInt(params.index) || 1) - 1
          await playStoredTrack(targetList.id, index, { clamp: true })
        }
        break
      case 'kw':
      case 'kg':
      case 'tx':
      case 'mg':
      case 'wy':
        void playSongListDetail(params.source, params.link, parseInt(params.index))
        break
    }
  }
}

export default () => {
  // 处理启动参数 search
  const initEnvParamSearch = useInitEnvParamSearch()

  // 处理启动参数 play
  const initEnvParamPlay = useInitEnvParamPlay()

  return (envParams: LX.EnvParams) => {
    initEnvParamSearch(envParams.cmdParams.search)
    void initEnvParamPlay(envParams.cmdParams.play)
  }
}

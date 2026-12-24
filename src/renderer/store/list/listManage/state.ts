import { LIST_IDS } from '@common/constants'
import { markRaw, reactive, ref } from '@common/utils/vueTools'

// Map 按访问顺序保存，最近使用的歌单排在末尾。
export const allMusicList: Map<string, LX.Music.MusicInfo[]> = markRaw(new Map())

export const defaultList = markRaw<LX.List.MyDefaultListInfo>({
  id: LIST_IDS.DEFAULT,
  name: 'list__name_default',
  // name: '试听列表',
})

export const loveList = markRaw<LX.List.MyLoveListInfo>({
  id: LIST_IDS.LOVE,
  name: 'list__name_love',
  // name: '我的收藏',
})
export const tempList = markRaw<LX.List.MyTempListInfo>({
  id: LIST_IDS.TEMP,
  name: '临时列表',
  meta: {},
})

export const userLists: LX.List.UserListInfo[] = reactive([])
export const userListsReady = ref(false)

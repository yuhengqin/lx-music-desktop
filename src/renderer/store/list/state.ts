import { reactive, shallowRef } from '@common/utils/vueTools'

export {
  allMusicList,
  defaultList,
  loveList,
  tempList,
  userLists,
  userListsReady,
} from '@renderer/store/list/listManage'
// import { reactive, ref, markRaw, Ref } from '@common/utils/vueTools'

// // const TEMP_LIST = 'TEMP_LIST'

// export const isInitedList: Ref<boolean> = ref(false)

// export const allList: Map<string, LX.Music.MusicInfo[]> = window.lxData.allList = markRaw(new Map())

// export const defaultList: Omit<LX.List.MyDefaultListInfo, 'list'> = reactive({
//   id: 'default',
//   name: '试听列表',
// })

// export const loveList: Omit<LX.List.MyLoveListInfo, 'list'> = reactive({
//   id: 'love',
//   name: '我的收藏',
// })

// export const tempList: Omit<LX.List.MyTempListInfo, 'list'> = reactive({
//   id: 'temp',
//   name: '临时列表',
//   meta: {},
// })

export const tempListMeta = {
  id: '',
  downloads: new Map<string, LX.Download.ListItem>(),
}


// export const userLists: LX.List.UserListInfo[] = window.lxData.userLists = reactive([])

export const collectionNotice = shallowRef<{
  message: 'list__collect_success' | 'leaderboard__collect_success' | 'lists__uncollect_kept' | 'lists__uncollect_removed'
  | 'list_add__success' | 'list_add__multiple_success'
  list?: LX.List.UserListInfo
}>()

export const fetchingListStatus = reactive<Record<string, boolean>>({})

export const listUpdateTimes = reactive<Record<string, string>>({})

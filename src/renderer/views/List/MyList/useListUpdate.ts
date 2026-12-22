import { ref } from '@common/utils/vueTools'
import { promptSyncSourceList } from '@renderer/store/list/syncSourceList'


export default () => {
  const isShowListUpdateModal = ref(false)

  const handleUpdateSourceList = (listInfo: LX.List.UserListInfo) => {
    void promptSyncSourceList(listInfo)
  }

  return {
    isShowListUpdateModal,
    handleUpdateSourceList,
  }
}

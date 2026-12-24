<template>
  <div id="my-list" :class="$style.container" @click="handleContainerClick">
    <MyList ref="myList" :list-id="listId" @show-menu="$refs.specialList ? $refs.specialList.hideMenu() : $refs.musicList?.handleMenuClick()" />
    <NeteaseLikes v-if="listId === LIKES_VIEW" ref="specialList" @show-menu="$refs.myList.handleMenuClick()" />
    <RecentPlays v-else-if="listId === RECENT_VIEW" ref="specialList" @show-menu="$refs.myList.handleMenuClick()" />
    <MusicList v-else ref="musicList" :list-id="listId" @show-menu="$refs.myList.handleMenuClick()" />
  </div>
</template>

<script>
import { setActiveDisplayListId } from '@renderer/store/list/action'
import { getListPrevSelectId } from '@renderer/utils/data'
import { LIKES_VIEW } from '@renderer/store/heartMode/likes'
import { RECENT_VIEW } from '@renderer/store/player/recentPlays'

import MyList from './MyList/index.vue'
import MusicList from './MusicList/index.vue'
import NeteaseLikes from './NeteaseLikes.vue'
import RecentPlays from './RecentPlays.vue'

export default {
  name: 'List',
  components: {
    MyList,
    MusicList,
    NeteaseLikes,
    RecentPlays,
  },
  async beforeRouteEnter(to, from, next) {
    let id = to.query.id
    if (!id) {
      id = await getListPrevSelectId()
      next({
        path: to.path,
        query: { id },
      })
    } else next()
  },
  beforeRouteUpdate(to, from) {
    // console.log(to, from)
    if (to.query.updated) return
    let id = to.query.id
    if (id == null) return
    // if (!getList(id)) {
    //   id = defaultList.id
    // }
    this.listId = id
    this.releaseDisplay = setActiveDisplayListId(id)
    const scrollIndex = to.query.scrollIndex
    const isAnimation = from.query.id == to.query.id
    if (id === RECENT_VIEW && scrollIndex != null) this.$refs.specialList?.locate?.()
    else this.$refs.musicList?.handleRestoreScroll(scrollIndex, isAnimation)

    return {
      path: '/list',
      query: { id, updated: true },
    }
  },
  beforeRouteLeave(to, from) {
    this.$refs.musicList?.saveListPosition()
  },
  data() {
    return {
      LIKES_VIEW,
      RECENT_VIEW,
      listId: null,
      releaseDisplay: null,
    }
  },
  created() {
    this.listId = this.$route.query.id
    this.releaseDisplay = setActiveDisplayListId(this.listId)
  },
  beforeUnmount() {
    this.releaseDisplay()
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  overflow: hidden;
  height: 100%;
  display: flex;
  position: relative;
}

</style>

<template>
  <div id="my-list" :class="$style.container">
    <MyList ref="myList" :list-id="listId" @show-menu="specialList ? specialList.hideMenu() : musicList?.handleMenuClick()" />
    <NeteaseLikes v-if="listId === LIKES_VIEW" ref="specialList" @show-menu="myList.handleMenuClick()" />
    <RecentPlays v-else-if="listId === RECENT_VIEW" ref="specialList" @show-menu="myList.handleMenuClick()" />
    <MusicList v-else ref="musicList" :list-id="listId" @show-menu="myList.handleMenuClick()" />
  </div>
</template>

<script>
import { shallowRef } from '@common/utils/vueTools'
import { setActiveDisplayListId } from '@renderer/store/list/action'
import { getListPrevSelectId } from '@renderer/utils/data'
import { LIKES_VIEW } from '@renderer/store/heartMode/likes'
import { RECENT_VIEW } from '@renderer/store/player/recentPlays'

import MyList from './MyList/index.vue'
import MusicList from './MusicList/index.vue'
import NeteaseLikes from './NeteaseLikes.vue'
import RecentPlays from './RecentPlays.vue'
import { parseScrollIndex } from './scrollIndex'

/** @param {import('vue-router').LocationQuery} query */
const getListId = ({ id }) => typeof id === 'string' && id ? id : null

export default {
  name: 'List',
  components: {
    MyList,
    MusicList,
    NeteaseLikes,
    RecentPlays,
  },
  async beforeRouteEnter(to, from, next) {
    if (!getListId(to.query)) {
      const id = await getListPrevSelectId()
      next({
        path: to.path,
        query: { id },
      })
    } else next()
  },
  beforeRouteUpdate(to, from) {
    if (to.query.updated) return
    const id = getListId(to.query)
    if (id == null) return
    this.listId = id
    this.releaseDisplay = setActiveDisplayListId(id)
    const scrollIndex = parseScrollIndex(to.query.scrollIndex)
    const isAnimation = from.query.id === id
    if (id === RECENT_VIEW && scrollIndex != null) this.specialList?.locate?.()
    else if (this.musicList) this.musicList.handleRestoreScroll(scrollIndex, isAnimation)
    else if (scrollIndex != null && id !== LIKES_VIEW) {
      // 从最近播放或红心页定位时，普通歌单在下一次渲染才挂载。
      void this.$nextTick(() => {
        if (this.listId === id) this.musicList?.handleRestoreScroll(scrollIndex, false)
      })
    }

    return {
      path: '/list',
      query: { id, updated: 'true' },
    }
  },
  beforeRouteLeave(to, from) {
    this.musicList?.saveListPosition()
  },
  setup() {
    /** @type {import('vue').ShallowRef<{ handleMenuClick(): void } | null>} */
    const myList = shallowRef(null)
    /** @type {import('vue').ShallowRef<{ hideMenu(): void, locate?(): void } | null>} */
    const specialList = shallowRef(null)
    /** @type {import('vue').ShallowRef<InstanceType<typeof MusicList> | null>} */
    const musicList = shallowRef(null)
    return { myList, specialList, musicList }
  },
  data() {
    return {
      LIKES_VIEW,
      RECENT_VIEW,
      /** @type {string | null} */
      listId: null,
      /** @type {ReturnType<typeof setActiveDisplayListId> | null} */
      releaseDisplay: null,
    }
  },
  created() {
    this.listId = getListId(this.$route.query)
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

import { createRouter, createWebHashHistory } from 'vue-router'
import { DEFAULT_SETTING } from '@common/constants'


const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    // 等待读取上次页面，避免恢复其他页面时先加载一次排行榜。
    { path: '/', component: { render: () => null } },
    {
      path: '/search',
      name: 'Search',
      component: async() => import(/* webpackChunkName: "view-search" */ './views/Search/index.vue'),
      meta: {
        name: 'Search',
      },
    },
    {
      path: '/songList/list',
      name: 'SongList',
      component: async() => import(/* webpackChunkName: "view-song-list" */ './views/songList/List/index.vue'),
      meta: {
        name: 'SongList',
      },
    },
    {
      path: '/songList/detail',
      name: 'SongListDetail',
      component: async() => import(/* webpackChunkName: "view-song-list-detail" */ './views/songList/Detail/index.vue'),
      meta: {
        name: 'SongList',
      },
    },
    {
      path: '/leaderboard',
      name: 'Leaderboard',
      component: async() => import(/* webpackChunkName: "view-leaderboard" */ './views/Leaderboard/index.vue'),
      meta: {
        name: 'Leaderboard',
      },
    },
    {
      path: '/list',
      name: 'List',
      component: async() => import(/* webpackChunkName: "view-list" */ './views/List/index.vue'),
      meta: {
        name: 'List',
      },
    },
    {
      path: '/download',
      name: 'Download',
      component: async() => import(/* webpackChunkName: "view-download" */ './views/Download/index.vue'),
      meta: {
        name: 'Download',
      },
    },
    {
      path: '/setting',
      name: 'Setting',
      component: async() => import(/* webpackChunkName: "view-setting" */ './views/Setting/index.vue'),
      meta: {
        name: 'Setting',
      },
    },
    { path: '/:pathMatch(.*)*', redirect: DEFAULT_SETTING.viewPrevState.url },
  ],
  linkActiveClass: 'active-link',
  linkExactActiveClass: 'exact-active-link',
})


export default router

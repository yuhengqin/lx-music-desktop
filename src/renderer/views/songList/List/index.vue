<template>
  <div :class="$style.container">
    <div :class="$style.header">
      <div :class="$style.left">
        <tag-list :source="source" :tag-id="tagId" :sort-id="sortId" />
        <sort-tab :source="source" :tag-id="tagId" :sort-id="sortId" />
      </div>
      <base-btn :class="$style.btn" outline min @click="visibleOpenSongListModal = true">{{ $t('songlist__import_input_show_btn') }}</base-btn>
      <base-selection :model-value="source" :class="$style.select" :list="sourceList" item-key="id" item-name="name" @update:model-value="handleToggleSource" />
    </div>
    <list-view :source="source" :tag-id="tagId" :sort-id="sortId" :page="page" />
    <open-list-modal v-model="visibleOpenSongListModal" :source-list="sourceList" />
  </div>
</template>

<script lang="ts">
import { computed, ref, watch } from '@common/utils/vueTools'
import { DEFAULT_SETTING } from '@common/constants'
import { getSongListSetting, setSongListSetting } from '@renderer/utils/data'
import TagList from './components/TagList.vue'
import SortTab from './components/SortTab.vue'
import OpenListModal from './components/OpenListModal.vue'
import ListView from './ListView.vue'
import { sources, sortList } from '@renderer/store/songList/state'
import { sourceNames } from '@renderer/store'
import { useRoute, useRouter } from '@common/utils/vueRouter'


const verifyQueryParams = async function(to: any, from: any, next: (route?: { path: string, query: any }) => void) {
  let _source = to.query.source
  let _tagId = to.query.tagId
  let _sortId = to.query.sortId
  let _page = to.query.page
  let changed = false

  if (_source == null) {
    const setting = await getSongListSetting()
    _source = setting.source
    if (_tagId == null) _tagId = setting.tagId
    if (_sortId == null) _sortId = setting.sortId
    changed = true
  }
  if (typeof _source !== 'string' || !sources.includes(_source as LX.OnlineSource)) {
    _source = DEFAULT_SETTING.songList.source
    changed = true
  }
  if (typeof _tagId !== 'string') {
    _tagId = ''
    changed = true
  }
  if (typeof _sortId !== 'string' || !_sortId) {
    _sortId = sortList[_source as LX.OnlineSource]?.[0]?.id ?? DEFAULT_SETTING.songList.sortId
    changed = true
  }
  if (typeof _page !== 'string' || !/^\d+$/.test(_page) || Number(_page) < 1) {
    _page = '1'
    changed = true
  }
  if (changed) {
    next({
      path: to.path,
      query: { ...to.query, source: _source, tagId: _tagId, sortId: _sortId, page: _page },
    })
    return
  }
  next()
  void setSongListSetting({ source: _source, tagId: _tagId, sortId: _sortId })
}


export default {
  components: {
    TagList,
    SortTab,
    ListView,
    OpenListModal,
  },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const visibleOpenSongListModal = ref(false)
    const route = useRoute()
    const router = useRouter()

    const source = computed<LX.OnlineSource>(() => {
      const value = route.query.source
      return typeof value === 'string' && sources.includes(value as LX.OnlineSource) ? value as LX.OnlineSource : DEFAULT_SETTING.songList.source as LX.OnlineSource
    })
    const tagId = computed(() => typeof route.query.tagId === 'string' ? route.query.tagId : '')
    const sortId = computed(() => typeof route.query.sortId === 'string' && route.query.sortId ? route.query.sortId : (sortList[source.value]?.[0]?.id ?? DEFAULT_SETTING.songList.sortId))
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })

    const sourceList = computed(() => {
      return sources.map(s => ({ id: s, name: sourceNames.value[s] }))
    })
    const handleToggleSource = (id: LX.OnlineSource) => {
      if (id == source.value) return
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          source: id,
          tagId: '',
          sortId: sortList[id]?.[0]?.id ?? DEFAULT_SETTING.songList.sortId,
          page: '1',
        },
      })
    }
    watch([source, tagId, sortId], ([_source, _tagId, _sortId]) => {
      void setSongListSetting({ source: _source, tagId: _tagId, sortId: _sortId })
    }, { immediate: true })

    return {
      source,
      tagId,
      sortId,
      page,
      sourceList,
      handleToggleSource,
      visibleOpenSongListModal,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  height: 100%;
  display: flex;
  flex-flow: column nowrap;
  position: relative;
}
.header {
  flex: none;
  width: 100%;
  display: flex;
  flex-flow: row nowrap;
  // padding-right: 5px;
  // box-sizing: border-box;
  padding-bottom: 5px;
}
.left {
  flex: auto;
  display: flex;
  flex-flow: row nowrap;
}

.btn {
  color: var(--color-font);
  transition: color @transition-fast;
  background: none !important;
  &:hover {
    color: var(--color-primary-font-hover);
  }
}


.select {
  font-size: @font-body;
  width: auto;
  flex: none;
  padding: 0 5px;

  &:hover {
    :global(.icon) {
      opacity: 1;
    }
  }


  :global {
    .label-content {
      background-color: transparent !important;
      transition: color @transition-fast;
      color: var(--color-font);
      // line-height: 38px;
      // height: 38px;
      border-radius: 0;
      &:hover {
        // background: none !important;
        color: var(--color-primary-font-hover);
        .icon {
          opacity: 1;
          // color: var(--color-primary-font-hover);
        }
      }
    }
    // .label {
    //   color: var(--color-font) !important;
    // }
    .icon {
      svg {
        width: .8em;
      }
      // opacity: .6;
      // transition: color @transition-fast;
      // color: var(--color-font-label);
    }

    .selection-list {
      max-height: 500px;
      box-shadow: 0 1px 4px 0 rgba(0,0,0,.2);
      li {
        // background-color: var(--color-main-background);
        text-align: center;
        line-height: 38px;
        font-size: 13px;
        &:hover {
          background-color: var(--color-button-background-hover);
        }
        &:active {
          background-color: var(--color-button-background-active);
        }
      }
    }
  }
}

</style>

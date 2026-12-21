<template>
  <div :class="$style.container">
    <div :class="$style.header">
      <base-btn :class="$style.back" min outline @click="handleBack">
        <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 5l-7 7 7 7M3 12h18" fill="none" stroke="currentColor" stroke-width="2" /></svg>
        {{ $t('back') }}
      </base-btn>
      <label :class="$style.source">
        {{ $t('search__source') }}
        <select :value="source" @change="handleSourceChange($event.target.value)">
          <option v-for="id in sources" :key="id" :value="id" @keydown.stop>{{ sourceNames[id] }}</option>
        </select>
      </label>
      <base-tab v-model="searchType" :list="searchTypes" @change="handleTypeChange" />
    </div>
    <div :class="$style.main">
      <song-list-list v-if="searchType == 'songlist'" v-show="searchText" :page="page" :source-id="source" />
      <music-list v-else v-show="searchText" :page="page" :source-id="source" />
      <blank-view :visible="!searchText" :source="source" />
    </div>
  </div>
</template>

<script>
import { DEFAULT_SETTING } from '@common/constants'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { searchQuery, searchText } from '@renderer/store/search/state'
import { getSearchSetting, setSearchSetting } from '@renderer/utils/data'
import { sources as searchSources } from '@renderer/store/search/music'

import MusicList from './MusicList/index.vue'
import SongListList from './SongListList/index.vue'
import BlankView from './components/BlankView.vue'
import { computed, ref } from '@common/utils/vueTools'
import { sourceNames } from '@renderer/store'

const defaultSource = DEFAULT_SETTING.search.source
const sources = [defaultSource, ...searchSources.filter(id => id != defaultSource)]
const source = ref(defaultSource)
const searchType = ref(null)
const page = ref(1)
let returnPath = DEFAULT_SETTING.viewPrevState.url

const verifyQueryParams = async(to, from, next) => {
  const fromResultDetail = from.name == 'SongListDetail' && from.query.fromName == 'Search'
  if (fromResultDetail && to.query.text == null && searchText.value) {
    next({ path: to.path, query: searchQuery.value })
    return
  }
  const { source: requestedSource, type, page: requestedPage } = to.query
  // 页内继续搜索沿用当前选择，从其他页面进入时默认聚合。
  const currentSource = requestedSource === undefined && from.path == to.path ? from.query.source : requestedSource
  const nextSource = sources.includes(currentSource) ? currentSource : defaultSource

  if (requestedSource !== nextSource || type == null) {
    const nextType = type ?? (await getSearchSetting()).type ?? DEFAULT_SETTING.search.type
    next({
      path: to.path,
      query: { ...to.query, source: nextSource, type: nextType },
    })
    return
  }
  source.value = nextSource
  searchType.value = type
  page.value = requestedPage ? parseInt(requestedPage) : 1
  if (from.name != 'Search' && !fromResultDetail) returnPath = from.name ? from.fullPath : DEFAULT_SETTING.viewPrevState.url
  searchQuery.value = to.query
  next()
  void setSearchSetting({ type })
}

export default {
  components: {
    MusicList,
    SongListList,
    BlankView,
  },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const route = useRoute()
    const router = useRouter()

    const handleBack = () => {
      const previous = window.history.state?.back
      if (previous == returnPath || (previous && router.resolve(previous).name == 'SongListDetail')) router.back()
      else void router.replace(returnPath)
    }

    const handleSourceChange = (id) => {
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          source: id,
          page: 1,
        },
      })
    }

    const searchTypes = computed(() => {
      return [
        { label: window.i18n.t('search__type_music'), id: 'music' },
        { label: window.i18n.t('search__type_songlist'), id: 'songlist' },
      ]
    })
    const handleTypeChange = (type) => {
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          type,
          page: 1,
        },
      })
    }


    return {
      handleBack,
      sources,
      sourceNames,
      source,
      handleSourceChange,
      searchTypes,
      searchType,
      handleTypeChange,
      page,
      searchText,
    }
  },
}


</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  display: flex;
  flex-flow: column nowrap;
}

.header {
  flex: none;
  display: flex;
  flex-flow: row nowrap;
  align-items: center;
  padding-left: 7px;
}

.back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  &:focus-visible {
    outline: 2px solid var(--color-primary);
  }
}

.source {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-left: 10px;
  margin-right: auto;
  font-size: 12px;
  color: var(--color-font);

  select, select::picker(select) {
    appearance: base-select;
    border: 0;
    border-radius: @radius-border;
    font: inherit;
    color: inherit;
  }

  select:focus-visible, option:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-primary) 55%, var(--color-font));
    outline-offset: -2px;
  }

  select {
    min-width: 100px;
    min-height: 28px;
    padding: 0 10px;
    align-items: center;
    background-color: var(--color-button-background);
    cursor: pointer;

    &:hover, &:open {
      background-color: var(--color-button-background-hover);
    }
    &::picker-icon {
      content: '';
      width: .48em;
      height: .48em;
      border: solid currentColor;
      border-width: 0 1.5px 1.5px 0;
      transform: translateY(-20%) rotate(45deg);
    }
    &:open::picker-icon {
      transform: translateY(20%) rotate(225deg);
    }
    &::picker(select) {
      margin-top: 4px;
      padding: 4px;
      background-color: var(--color-content-background);
      box-shadow: 0 2px 10px rgba(0, 0, 0, .18);
    }
  }

  option {
    min-height: 30px;
    padding: 0 8px;
    border-radius: @form-radius;
    cursor: pointer;
    &:checked {
      background-color: var(--color-button-background);
    }
    &:hover, &:focus-visible {
      background-color: var(--color-button-background-hover);
    }
  }
}

.main {
  position: relative;
  flex: auto;
  // min-height: 0;
}
</style>

<template>
  <div :class="$style.container">
    <h1 v-if="text" :class="$style.queryTitle">
      <span :class="$style.queryLabel">{{ $t('search') }}</span> <bdi :class="$style.queryText">{{ text }}</bdi>
    </h1>
    <div :class="$style.header">
      <base-tab :model-value="searchType" :list="searchTypes" @change="handleTypeChange" />
      <label :class="$style.source">
        <span :class="$style.srOnly">{{ $t('search__source') }}</span>
        <select :value="source" :aria-label="$t('search__source')" @change="handleSourceChange">
          <option v-for="id in sources" :key="id" :value="id" @keydown.stop>{{ sourceNames[id] }}</option>
        </select>
      </label>
      <refresh-notice v-if="notice" :notice="notice" :class="$style.headerNotice" @retry="handleRetry" />
    </div>
    <div :class="$style.main">
      <song-list-list v-if="searchType == 'songlist'" v-show="text" :page="page" :source-id="source" :text="text" />
      <music-list v-else v-show="text" :page="page" :source-id="source" :text="text" />
      <blank-view :visible="!text" />
    </div>
  </div>
</template>

<script>
import { DEFAULT_SETTING } from '@common/constants'
import { useRoute, useRouter } from '@common/utils/vueRouter'
import { getSearchSetting, setSearchSetting } from '@renderer/utils/data'
import { sources as searchSources } from '@renderer/store/search/music'
import { computed } from '@common/utils/vueTools'
import { sourceNames } from '@renderer/store'
import { searchRefreshNotice } from '@renderer/store/search/state'
import { runRefresh } from '@renderer/utils/refreshView'
import RefreshNotice from '@renderer/components/common/RefreshNotice.vue'

import MusicList from './MusicList/index.vue'
import SongListList from './SongListList/index.vue'
import BlankView from './components/BlankView.vue'

const defaultSource = searchSources.find(id => id === DEFAULT_SETTING.search.source) ?? 'all'
const sources = [defaultSource, ...searchSources.filter(id => id != defaultSource)]

const verifyQueryParams = async(to, from, next) => {
  const query = to.query
  let source = query.source
  let type = query.type
  let page = query.page
  let changed = false

  if (source == null || !sources.includes(source)) {
    source = defaultSource
    changed = true
  }
  if (type !== 'music' && type !== 'songlist') {
    type = type == null ? ((await getSearchSetting()).type ?? DEFAULT_SETTING.search.type) : DEFAULT_SETTING.search.type
    changed = true
  }
  if (typeof page !== 'string' || !/^\d+$/.test(page) || Number(page) < 1) {
    page = '1'
    changed = true
  }
  if (changed) {
    next({
      path: to.path,
      query: { ...query, source, type, page },
    })
    return
  }
  next()
  void setSearchSetting({ type })
}

export default {
  components: {
    MusicList,
    SongListList,
    BlankView,
    RefreshNotice,
  },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const route = useRoute()
    const router = useRouter()

    const source = computed(() => {
      const value = route.query.source
      return sources.find(id => id === value) ?? defaultSource
    })
    const searchType = computed(() => route.query.type === 'songlist' ? 'songlist' : 'music')
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })
    const text = computed(() => typeof route.query.text === 'string' ? route.query.text : '')
    const notice = computed(() => {
      const kind = searchRefreshNotice.value
      if (!kind) return null
      if (kind === 'load-partial') return { text: window.i18n.t('search__partial_failed'), kind: 'partial', retry: false }
      if (kind === 'refresh-partial') return { text: window.i18n.t('search__refresh_partial'), kind: 'partial', retry: false }
      return { text: window.i18n.t('refresh__failed'), kind: 'failed', retry: true }
    })
    const handleRetry = () => { void runRefresh() }

    const handleSourceChange = (event) => {
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          source: event.currentTarget.value,
          page: '1',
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
          page: '1',
        },
      })
    }

    return {
      sources,
      sourceNames,
      source,
      handleSourceChange,
      searchTypes,
      searchType,
      handleTypeChange,
      page,
      text,
      notice,
      handleRetry,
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

.queryTitle {
  flex: none;
  display: flex;
  gap: 8px;
  min-width: 0;
  box-sizing: border-box;
  min-height: var(--query-height);
  padding: 0 var(--page-inset);
  align-items: center;
  font-size: @font-title;
  font-weight: 600;
  line-height: 30px;
  white-space: nowrap;
}

.queryLabel {
  flex: none;
}

.queryText {
  min-width: 0;
  .mixin-ellipsis-1();
  color: var(--color-font);
  font-weight: 500;
  user-select: text;
}

.header {
  flex: none;
  display: flex;
  flex-flow: row nowrap;
  align-items: center;
}

.headerNotice {
  margin-left: 8px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 45%;
}

.source {
  display: flex;
  align-items: center;
  margin: 0;
  font-size: @font-body;
  color: var(--color-font);

  select, select::picker(select) {
    appearance: base-select;
    border: 0;
    border-radius: @radius-border;
    font: inherit;
    color: inherit;
  }

  select:focus-visible, option:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }

  select {
    min-width: 0;
    min-height: 30px;
    padding: 0 8px;
    align-items: center;
    background-color: transparent;
    cursor: pointer;
    transition: background-color @transition-fast;

    &:hover, &:open {
      background-color: var(--color-primary-alpha-900);
    }
    &:active {
      background-color: var(--color-primary-alpha-800);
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

.srOnly {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.main {
  position: relative;
  flex: auto;
  // min-height: 0;
}
</style>

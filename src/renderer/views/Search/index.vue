<template>
  <div :class="$style.container">
    <div :class="$style.header">
      <label :class="$style.source">
        <span :class="$style.srOnly">{{ $t('search__source') }}</span>
        <select :value="source" :aria-label="$t('search__source')" @change="handleSourceChange($event.target.value)">
          <option v-for="id in sources" :key="id" :value="id" @keydown.stop>{{ sourceNames[id] }}</option>
        </select>
      </label>
      <base-tab :model-value="searchType" :list="searchTypes" @change="handleTypeChange" />
    </div>
    <div :class="$style.main">
      <song-list-list v-if="searchType == 'songlist'" v-show="text" :page="page" :source-id="source" :text="text" />
      <music-list v-else v-show="text" :page="page" :source-id="source" :text="text" />
      <blank-view :visible="!text" :source="source" />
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

import MusicList from './MusicList/index.vue'
import SongListList from './SongListList/index.vue'
import BlankView from './components/BlankView.vue'

const defaultSource = DEFAULT_SETTING.search.source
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
  },
  beforeRouteEnter: verifyQueryParams,
  beforeRouteUpdate: verifyQueryParams,
  setup() {
    const route = useRoute()
    const router = useRouter()

    const source = computed(() => {
      const value = route.query.source
      return typeof value === 'string' && sources.includes(value) ? value : defaultSource
    })
    const searchType = computed(() => route.query.type === 'songlist' ? 'songlist' : 'music')
    const page = computed(() => {
      const value = Number.parseInt(String(route.query.page ?? ''))
      return Number.isFinite(value) && value > 0 ? value : 1
    })
    const text = computed(() => typeof route.query.text === 'string' ? route.query.text : '')

    const handleSourceChange = (id) => {
      void router.replace({
        path: route.path,
        query: {
          ...route.query,
          source: id,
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

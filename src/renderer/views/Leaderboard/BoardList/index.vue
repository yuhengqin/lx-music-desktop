<template>
  <ul ref="dom_lists_list" class="scroll" :class="$style.listsContent">
    <li v-if="loadError" :class="$style.loadError" role="status">
      <span>{{ $t('list__load_failed') }}</span>
      <button type="button" @click="retryLoad">{{ $t('retry') }}</button>
    </li>
    <li
      v-for="(item, index) in list"
      :key="item.id" :class="[$style.listsItem, { [$style.active]: item.id == boardId }, { [$style.clicked]: rightClickItemIndex == index }]"
      :aria-label="item.name" @click="handleToggleList(item.id)" @contextmenu="handleRigthClick($event, index)"
    >
      <span :class="$style.listsLabel">
        <transition name="list-active">
          <svg-icon v-if="item.id == boardId" name="angle-right-solid" :class="$style.activeIcon" />
        </transition>
        {{ item.name }}
      </span>
    </li>
  </ul>
  <base-menu
    v-model="isShowMenu"
    :menus="menus"
    :xy="menuLocation"
    item-name="name"
    @menu-click="handleMenuClick"
  />
</template>

<script>
import { createSearchReturn } from '@renderer/utils/compositions/useSearchReturn'
import { nextTick, onBeforeUnmount, watch, shallowReactive, ref } from '@common/utils/vueTools'
import { clearListDetail, getBoardsList, setBoard } from '@renderer/store/leaderboard/action'
import { boardListLoading, boards, listDetailInfo } from '@renderer/store/leaderboard/state'
import useMenu from './useMenu'
import { useRouter, useRoute } from '@common/utils/vueRouter'

const useSearchReturn = createSearchReturn()
</script>

<script setup>
const props = defineProps({
  source: {
    type: String,
    required: true,
  },
  boardId: {
    type: [String, undefined],
    default: undefined,
  },
})

const emit = defineEmits(['show-menu'])

const router = useRouter()
const route = useRoute()
const dom_lists_list = ref(null)
let pendingScroll = useSearchReturn(() => dom_lists_list.value?.scrollTop ?? 0)

const list = shallowReactive([])
const rightClickItemIndex = ref(-1)
const loadError = ref(false)
const reloadToken = ref(0)
let loadId = 0

const handleToggleList = (id) => {
  if (id === props.boardId) return
  void router.replace({
    path: route.path,
    query: {
      ...route.query,
      source: props.source,
      boardId: id,
      page: '1',
    },
  })
}

const {
  menus,
  menuLocation,
  isShowMenu,
  showMenu,
  menuClick,
} = useMenu({ emit, list })

const handleRigthClick = (event, index) => {
  rightClickItemIndex.value = index
  showMenu(event, index)
}
const handleMenuClick = (action) => {
  if (rightClickItemIndex.value < 0) return
  let index = rightClickItemIndex.value
  rightClickItemIndex.value = -1
  menuClick(action, index, props.source)
}


const retryLoad = () => { reloadToken.value++ }

watch([() => props.source, reloadToken], async([source]) => {
  if (!source) {
    boardListLoading.value = false
    return
  }
  const current = ++loadId
  loadError.value = false
  let boardList = boards[source]
  if (boardList == null) {
    boardListLoading.value = true
    try {
      boardList = await getBoardsList(source)
    } catch (error) {
      console.log(error)
      if (current === loadId) {
        boardListLoading.value = false
        loadError.value = true
        list.splice(0, list.length)
        // 榜单目录不可用时不能继续显示上一平台的榜目录或歌曲。
        if (!props.boardId) {
          clearListDetail()
          listDetailInfo.noItemLabel = window.i18n.t('list__load_failed')
        }
      }
      return
    }
    if (current !== loadId || props.source !== source) return
    setBoard(boardList, source)
  }
  boardListLoading.value = false
  list.splice(0, list.length, ...boardList.list)
  const hasBoard = boardList.list.some(item => item.id === props.boardId)
  if (!hasBoard && boardList.list.length) {
    // 当前榜单缺失或失效时回到该来源的第一个榜单，保持页码的意义。
    void router.replace({
      path: route.path,
      query: { ...route.query, source, boardId: boardList.list[0].id, page: '1' },
    })
    return
  }
  await nextTick()
  if (current !== loadId || props.source !== source) return
  if (pendingScroll != null) {
    dom_lists_list.value.scrollTop = pendingScroll
    pendingScroll = undefined
  } else {
    dom_lists_list.value.scrollTop = 0
  }
}, {
  immediate: true,
})

watch(() => boards[props.source], boardList => {
  if (!boardList) return
  list.splice(0, list.length, ...boardList.list)
})

onBeforeUnmount(() => {
  loadId++
  boardListLoading.value = false
})

defineExpose({ hideMenu: handleMenuClick })

</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.listsContent {
  flex: auto;
  min-width: 0;
  overflow-y: scroll;
  // overflow-y: scroll !important;
  // border-right: 1px solid rgba(0, 0, 0, 0.12);
}
.listsItem {
  position: relative;
  transition: .3s ease;
  transition-property: color, background-color;
  background-color: transparent;
  &:hover:not(.active) {
    background-color: var(--color-primary-background-hover);
    cursor: pointer;
  }
  &.active {
    // background-color:
    color: var(--color-primary);
    font-weight: 500;
  }
  &.selected {
    background-color: var(--color-primary-font-active);
  }
  &.clicked {
    background-color: var(--color-primary-background-hover);
  }
  &.editing {
    padding: 0 12px;
    background-color: var(--color-primary-background-hover);
    .loadError {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  font-size: 12px;
  color: var(--color-font-label);
  button {
    padding: 2px 4px;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--color-font);
    text-decoration: underline;
    cursor: pointer;
    &:hover { background-color: var(--color-primary-alpha-900); }
    &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
  }
}
.listsLabel {
      display: none;
    }
    .listsInput {
      display: block;
    }
  }
}
.activeIcon {
  height: .9em;
  width: .9em;
  margin-left: -0.45em;
  vertical-align: -0.05em;
}
.loadError {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 10px;
  font-size: 12px;
  color: var(--color-font-label);
  button {
    padding: 2px 4px;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--color-font);
    text-decoration: underline;
    cursor: pointer;
    &:hover { background-color: var(--color-primary-alpha-900); }
    &:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
  }
}
.listsLabel {
  display: block;
  height: 100%;
  padding: 0 12px;
  font-size: 14px;
  line-height: 40px;
  .mixin-ellipsis-1();
}


</style>


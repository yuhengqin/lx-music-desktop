<template>
  <teleport to="#view">
    <div v-show="isShow" ref="dom_container" :class="$style.container">
      <transition enter-active-class="animated-fast zoomIn" leave-active-class="animated zoomOut" @after-leave="handleAnimated">
        <div v-show="visible" :class="$style.search">
          <div :class="$style.form">
            <input
              ref="dom_input" v-model.trim="text" class="ignore-esc" :placeholder="placeholder || $t('list__search')" :aria-label="$t('list__search')"
              @paste="handlePaste" @input.capture="handleInputCapture" @input="pendingPaste = false"
              @keydown.arrow-down.arrow-up.prevent @keyup.arrow-down.prevent.exact="handleKeyDown" @keyup.arrow-up.prevent.exact="handleKeyUp"
              @keyup.enter="!$event.isComposing && handleTemplistClick(resultAt(selectIndex), $event)"
              @keyup.escape.prevent.exact="handleKeyEsc" @keydown="handleModifier" @keyup="handleModifier"
              @blur="handleBlur" @contextmenu="handleContextMenu"
            >
            <button type="button" :aria-label="$t('btn_close')" @click="handleHide">
              <slot>
                <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" height="70%" viewBox="0 0 212.982 212.982" space="preserve">
                  <use xlink:href="#icon-delete" />
                </svg>
              </slot>
            </button>
          </div>
          <VirtualizedList
            ref="dom_list" v-slot="{ item, index }" class="scroll" :class="$style.list"
            :list="resultList" :pages="results" key-name="id" :item-height="itemHeight" :style="{ height: listHeight + 'px' }"
            tabindex="-1" @mousedown.prevent
          >
            <div :class="[$style.row, { [$style.select]: selectIndex === index }]" @mouseenter="selectIndex = index" @click="handleTemplistClick(item, $event)">
              <div :class="$style.img" />
              <div :class="$style.text">
                <h3 :class="$style.text">{{ item.name }} - {{ item.singer }}</h3>
                <h3 v-if="item.meta?.albumName" :class="[$style.text, $style.albumName]">{{ item.meta.albumName }}</h3>
              </div>
              <div :class="$style.source">{{ item.source }}</div>
            </div>
          </VirtualizedList>
          <div v-if="results?.failed" :class="$style.status" role="alert">
            {{ $t('refresh__failed') }}
            <base-btn @click="queueSearch">{{ $t('retry') }}</base-btn>
          </div>
          <div v-else-if="results?.loading" :class="$style.status" role="status">{{ $t('loading') }}</div>
          <div v-else-if="results?.ready && !resultCount" :class="$style.status" role="status">
            {{ $t('list__batch_action', { name: $t('list__search'), count: 0 }) }}
          </div>
        </div>
      </transition>
    </div>
  </teleport>
</template>

<script>
import { debounce } from '@common/utils'
import { clipboardReadText } from '@common/utils/electron'
import { shallowRef, toRaw } from '@common/utils/vueTools'
import BaseVirtualizedList from '@renderer/components/base/VirtualizedList.vue'

/**
 * @typedef {import('@renderer/components/material/SongTable/types').RowSlot} RowSlot
 * @typedef {import('../playlistPages').PlaylistPages} PlaylistPages
 * @typedef {{
 *   $props: { list: LX.Music.MusicInfo[], pages?: PlaylistPages, keyName: keyof LX.Music.MusicInfo, itemHeight: number },
 *   $slots: { default(row: RowSlot): import('vue').VNode[] },
 *   $el: HTMLElement,
 *   getScrollTop(): number,
 *   scrollToIndex(index: number, offset?: number): void
 * }} SearchResultList
 */
/** @type {new () => SearchResultList} */
const VirtualizedList = BaseVirtualizedList

export default {
  components: { VirtualizedList },
  props: {
    listId: { type: String, default: '' },
    listVersion: { type: Number, default: 0 },
    placeholder: {
      type: String,
      default: '',
    },
    pages: {
      /** @type {import('vue').PropType<PlaylistPages>} */
      type: Object,
      default: null,
    },
    list: {
      /** @type {import('vue').PropType<LX.Music.MusicInfo[]>} */
      type: Array,
      default() {
        return []
      },
    },
    visible: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['action'],
  setup() {
    /** @type {import('vue').ShallowRef<HTMLDivElement | null>} */
    const dom_container = shallowRef(null)
    /** @type {import('vue').ShallowRef<HTMLInputElement | null>} */
    const dom_input = shallowRef(null)
    /** @type {import('vue').ShallowRef<SearchResultList | null>} */
    const dom_list = shallowRef(null)
    /** @type {import('vue').ShallowRef<PlaylistPages | null>} */
    const results = shallowRef(null)
    return { dom_container, dom_input, dom_list, results }
  },
  data() {
    return {
      text: '',
      selectIndex: -1,
      itemHeight: 46,
      cachedKey: null,
      searchRequestId: 0,
      pendingPaste: false,
      waitingForPage: false,
      /** @type {((requestId: number) => void) | null} */
      handleDelaySearch: null,
      maxHeight: 0,
      /** @type {LX.Music.MusicInfo[]} */
      resultList: [],
      isModDown: false,
      isShow: false,
    }
  },
  computed: {
    resultCount() {
      return this.results?.total ?? this.resultList.length
    },
    listHeight() {
      return Math.min(this.maxHeight, (this.results?.total ?? this.resultList.length) * this.itemHeight)
    },
  },
  watch: {
    text: { flush: 'sync', handler: 'queueSearch' },
    listId: 'queueSearch',
    listVersion: 'queueSearch',
    'pages.ready'(ready) {
      if (!ready) this.queueSearch()
      else if (this.waitingForPage) void this.handleSearch(this.searchRequestId)
    },
    visible(n) {
      if (n) {
        this.isShow = true
        this.init()
      } else {
        this.isModDown = false
        this.resetSearch()
      }
    },
  },
  created() {
    this.handleDelaySearch = debounce(this.handleSearch, 25)
    this.isShow = this.visible
  },
  mounted() {
    this.init()
    window.key_event.on('key_mod+f_down', this.handle_key_mod_f_down)
  },
  beforeUnmount() {
    this.resetSearch()
    window.key_event.off('key_mod+f_down', this.handle_key_mod_f_down)
  },
  methods: {
    init() {
      if (!this.visible) return
      if (this.pages?.ready) void this.pages.prepareSearch()
      this.queueSearch()
      this.$nextTick(() => {
        if (!this.visible || !this.dom_input) return
        this.maxHeight = Math.max(0, this.dom_container.offsetParent.clientHeight - this.dom_list.$el.offsetTop - 70)
        this.dom_input.focus()
      })
    },
    resetSearch() {
      this.searchRequestId++
      this.pendingPaste = false
      this.waitingForPage = false
      this.selectIndex = -1
      this.results?.dispose()
      this.results = null
      this.resultList = []
    },
    queueSearch() {
      const immediate = this.pendingPaste
      this.resetSearch()
      if (!this.visible || !this.text) return
      if (immediate) void this.handleSearch(this.searchRequestId)
      else this.handleDelaySearch(this.searchRequestId)
    },
    handlePaste() {
      this.pendingPaste = true
      // 空剪贴板可能没有 input，等价替换也不会触发 text 的同步监听。
      queueMicrotask(() => { this.pendingPaste = false })
    },
    handleInputCapture(event) {
      // 原生粘贴的两个事件之间可能先执行微任务，在 v-model 写入前核对输入来源。
      if (event.inputType) this.pendingPaste = event.inputType === 'insertFromPaste'
    },
    handleBlur() {
      this.pendingPaste = false
      this.isModDown = false
    },
    handleKeyEsc() {
      if (this.text.length > 0) {
        this.text = ''
      } else {
        this.handleHide()
      }
    },
    handleModifier(event) {
      this.isModDown = event.ctrlKey || event.metaKey
    },
    handle_key_mod_f_down() {
      if (this.visible) this.dom_input.focus()
    },
    handleAnimated() {
      if (this.visible) return
      this.isShow = false
    },
    resultAt(index) {
      return this.results ? this.results.get(index) : this.resultList[index]
    },
    handleTemplistClick(item, event) {
      if (!item || (this.pages && (!this.results?.active || !this.pages.active))) return
      this.sendEvent('listClick', { id: item.id, isPlay: this.isModDown || event.ctrlKey || event.metaKey })
    },
    handleHide() {
      this.resetSearch()
      this.sendEvent('hide')
    },
    sendEvent(action, data) {
      this.$emit('action', {
        action,
        data,
      })
    },
    handleKeyDown() {
      if (this.resultCount) {
        this.selectIndex = this.selectIndex + 1 < this.resultCount ? this.selectIndex + 1 : 0
        this.handleScrollList()
      } else if (this.selectIndex > -1) {
        this.selectIndex = -1
      }
    },
    handleKeyUp() {
      if (this.resultCount) {
        this.selectIndex = this.selectIndex - 1 < -1 ? this.resultCount - 1 : this.selectIndex - 1
        this.handleScrollList()
      } else if (this.selectIndex > -1) {
        this.selectIndex = -1
      }
    },
    handleScrollList() {
      if (this.selectIndex < 0) return
      const list = this.dom_list
      const top = this.selectIndex * this.itemHeight
      const scrollTop = list.getScrollTop()
      if (top < scrollTop) list.scrollToIndex(this.selectIndex)
      else if (top + this.itemHeight > scrollTop + this.listHeight) {
        list.scrollToIndex(this.selectIndex, this.itemHeight - this.listHeight)
      }
    },
    handleContextMenu() {
      const dom_input = this.dom_input
      if (!dom_input) return
      const str = clipboardReadText().trim().replace(/\s+/g, ' ')
      const text = dom_input.value
      const start = dom_input.selectionStart ?? dom_input.selectionEnd ?? text.length
      const end = dom_input.selectionEnd ?? start
      const prefix = text.slice(0, start) + str
      const value = (prefix + text.slice(end)).trim()
      dom_input.value = value
      if (dom_input.selectionStart !== null) {
        const caret = Math.min(prefix.trimStart().length, value.length)
        dom_input.setSelectionRange?.(caret, caret)
      }
      this.pendingPaste = value !== this.text
      this.text = value
    },
    /** @param {number} requestId */
    async handleSearch(requestId) {
      if (requestId !== this.searchRequestId) return
      if (this.pages) {
        if (!this.pages.active) return
        this.waitingForPage = !this.pages.ready
        if (this.waitingForPage) return
        const results = this.results = this.pages.search(this.text)
        this.dom_list.scrollToIndex(0)
        await results.load()
        return
      }
      const query = { listId: this.listId, version: this.listVersion, text: this.text }
      const key = `${query.listId}:${query.version}`
      const worker = window.lx.worker.main
      let response
      if (this.cachedKey === key) {
        response = await worker.searchListMusicCached(query)
        if (requestId !== this.searchRequestId) return
      }
      const list = toRaw(this.list)
      if (!response?.hit) {
        const items = list.map(({ id, name, singer, meta }) => ({ id, name, singer, albumName: meta?.albumName ?? '' }))
        response = await worker.searchListMusicCached({ ...query, items })
        if (requestId !== this.searchRequestId) return
        this.cachedKey = key
      }
      this.resultList = response.results.map(({ index }) => list[index])
      this.dom_list.scrollToIndex(0)
    },
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.container {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  top: 20px;
  width: 45%;
  height: 34px;
  z-index: 99;
}

.search {
  position: absolute;
  width: 100%;
  border-radius: 4px;
  transition: box-shadow .4s ease, background-color @transition-normal;
  display: flex;
  flex-flow: column nowrap;
  background-color: var(--color-primary-light-600-alpha-100);
  box-shadow: 0 1px 2px rgba(0,0,0,0.07),
                0 2px 4px rgba(0,0,0,0.07),
                0 4px 8px rgba(0,0,0,0.07),
                0 8px 16px rgba(0,0,0,0.07),
                0 16px 32px rgba(0,0,0,0.07),
                0 32px 64px rgba(0,0,0,0.07);

  &.active {
    .form {
      input {
        border-bottom-left-radius: 0;

      }
      button {
        border-bottom-right-radius: 0;
      }
    }
  }
  .form {
    display: flex;
    height: 34px;
    position: relative;
    input {
      flex: auto;
      // border: 1px solid;
      border-top-left-radius: 4px;
      border-bottom-left-radius: 4px;
      background-color: transparent;
      // border-bottom: 2px solid var(--color-primary);
      // border-color: var(--color-primary);
      border: none;

      outline: none;
      padding: 0 5px;
      overflow: hidden;
      font-size: @font-body;
      line-height: 34px;
      &::placeholder {
        color: var(--color-button-font);
        font-size: .98em;
      }
    }
    button {
      flex: none;
      border: none;
      // background-color: @color-search-form-background;
      background-color: transparent;
      outline: none;
      border-top-right-radius: 4px;
      border-bottom-right-radius: 4px;
      cursor: pointer;
      height: 100%;
      padding: 6px 9px;
      color: var(--color-button-font);
      transition: background-color .2s ease;
      opacity: 0.8;

      &:hover {
        background-color: var(--color-button-background-hover);
      }
      &:active {
        background-color: var(--color-button-background-active);
      }
    }
  }
  .status {
    font-size: @font-secondary;
    padding: 8px;
    text-align: center;
  }
  .list {
    // background-color: @color-search-form-background;
    font-size: 13px;
    transition: .3s ease;
    height: 0;
    transition-property: height;
    position: relative;
    scroll-behavior: smooth;

    .row {
      box-sizing: border-box;
      height: 100%;
      align-items: center;
      position: relative;
      cursor: pointer;
      padding: 0 5px;
      transition: background-color .2s ease;
      line-height: 1.3;
      display: flex;
      flex-flow: row nowrap;

      &.select {
        background-color: var(--color-primary-dark-100-alpha-700);
      }
      border-radius: 4px;
      // &:last-child {
      //   border-bottom-left-radius: 4px;
      //   border-bottom-right-radius: 4px;
      // }
    }
  }
}

.img {
  flex: none;
}
.text {
  min-width: 0;
  flex: auto;
  .mixin-ellipsis-1();
}
.albumName {
  font-size: 12px;
  opacity: 0.6;
  .mixin-ellipsis-1();
}
.source {
  flex: none;
  font-size: 12px;
  opacity: 0.5;
  padding: 0 5px;
  display: flex;
  align-items: center;
  // transform: rotate(45deg);
  // background-color:
}

</style>

<template>
  <component
    :is="containerEl"
    ref="dom_scrollContainer"
    :class="containerClass"
    tabindex="0"
    style="outline: none; height: 100%; overflow-y: auto; overflow-anchor: none; position: relative; display: block; contain: strict;"
  >
    <component :is="contentEl" :class="contentClass" :style="contentStyle">
      <div v-for="item in views" :key="item.key" :style="item.style">
        <slot name="default" v-bind="{ item: item.item, index: item.index }" />
      </div>
    </component>
    <slot name="footer" />
  </component>
</template>

<script>
import {
  computed,
  ref,
  nextTick,
  watch,
  onMounted,
  onBeforeUnmount,
} from 'vue'

/**
 * 生成防抖函数
 * @param {*} fn
 * @param {*} delay
 */
export const debounce = (fn, delay = 100) => {
  let timer = null
  let _args = null
  return /** @this {unknown} */ function(...args) {
    _args = args
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fn.apply(this, _args)
    }, delay)
  }
}

const easeInOutQuad = (t, b, c, d) => {
  t /= d / 2
  if (t < 1) return (c / 2) * t * t + b
  t--
  return (-c / 2) * (t * (t - 2) - 1) + b
}
const handleScroll = (element, to, duration = 300, callback = () => {}, onCancel = () => {}) => {
  if (!element) { callback(); return }
  const start = element.scrollTop || element.scrollY || 0
  let cancel = false
  if (to > start) {
    let maxScrollTop = element.scrollHeight - element.clientHeight
    if (to > maxScrollTop) to = maxScrollTop
  } else if (to < start) {
    if (to < 0) to = 0
  } else { callback(); return }
  const change = to - start
  const increment = 10
  if (!change) { callback(); return }

  let currentTime = 0
  let val
  let cancelCallback

  const animateScroll = () => {
    currentTime += increment
    val = parseInt(easeInOutQuad(currentTime, start, change, duration))
    if (element.scrollTo) {
      element.scrollTo(0, val)
    } else {
      element.scrollTop = val
    }
    if (currentTime < duration) {
      if (cancel) {
        cancelCallback()
        onCancel()
        return
      }
      window.setTimeout(animateScroll, increment)
    } else {
      callback()
    }
  }
  animateScroll()
  return (callback) => {
    cancelCallback = callback
    cancel = true
  }
}

export default {
  name: 'VirtualizedList',
  props: {
    containerEl: {
      type: String,
      default: 'div',
    },
    containerClass: {
      type: String,
      default: 'virtualized-list',
    },
    contentEl: {
      type: String,
      default: 'div',
    },
    contentClass: {
      type: String,
      default: 'virtualized-list-content',
    },
    // 可选的单行展开区。list、插槽 index 和对外的索引仍只计主行。
    expansion: { type: Object, default: null },
    itemHeight: {
      type: Number,
      required: true,
    },
    keyName: {
      type: [String, Function],
      required: true,
    },
    list: {
      type: Array,
      required: true,
    },
  },
  emits: ['scroll'],
  setup(props, { emit }) {
    const views = ref([])
    const dom_scrollContainer = ref(null)
    let isListScrolling = false
    const isListScrollingRef = ref(false)
    let startIndex = -1
    let endIndex = -1
    let scrollTop = -1
    let cachedList = []
    let cancelScroll = null
    let isAutoScrolling = false
    let scrollToValue = 0

    const itemTop = index => index * props.itemHeight +
      (props.expansion && index > props.expansion.index ? props.expansion.height : 0)
    const collapsedOffset = (offset, expansion = props.expansion, height = props.itemHeight) => {
      if (!expansion?.height) return offset
      const bottom = (expansion.index + 1) * height
      if (offset < bottom) return offset
      if (offset < bottom + expansion.height) return bottom - height
      return offset - expansion.height
    }

    const createList = (startIndex, endIndex) => {
      const cache = cachedList.slice(startIndex, endIndex)
      const list = props.list.slice(startIndex, endIndex).map((item, i) => {
        if (cache[i]) return cache[i]
        const index = startIndex + i
        const top = itemTop(index)
        const height = props.itemHeight + (index === props.expansion?.index ? props.expansion.height : 0)
        return cachedList[index] = {
          item,
          top,
          style: { position: 'absolute', left: 0, right: 0, top: top + 'px', height: height + 'px' },
          index,
          key: typeof props.keyName === 'function' ? props.keyName(item) : item[props.keyName],
        }
      })
      return list
    }

    const updateView = (currentScrollTop = dom_scrollContainer.value?.scrollTop) => {
      if (!dom_scrollContainer.value) return
      const itemHeight = props.itemHeight
      const currentStartIndex = Math.floor(collapsedOffset(currentScrollTop) / itemHeight)
      const bottom = currentScrollTop + dom_scrollContainer.value.clientHeight
      const currentEndIndex = props.expansion
        ? Math.floor(collapsedOffset(bottom) / itemHeight) + 1
        : currentStartIndex + Math.ceil(dom_scrollContainer.value.clientHeight / itemHeight)
      if (currentScrollTop === scrollTop && startIndex >= 0 && endIndex >= currentEndIndex) return
      // 搜索行的控件可以按 Tab 连续访问，视口两端各保留一行。
      const start = Math.max(0, currentStartIndex - (props.expansion ? 1 : 0))
      const end = currentEndIndex + 1
      if (props.expansion) views.value = createList(start, end)
      else requestAnimationFrame(() => { views.value = createList(start, end) })
      startIndex = currentStartIndex
      endIndex = currentEndIndex
      scrollTop = currentScrollTop
    }

    const setStopScrollStatus = debounce(() => {
      isListScrolling = false
      isListScrollingRef.value = false
    }, 200)
    const onScroll = event => {
      if (!isListScrolling) isListScrolling = isListScrollingRef.value = true
      setStopScrollStatus()

      const currentScrollTop = dom_scrollContainer.value.scrollTop
      if (Math.abs(currentScrollTop - scrollTop) > props.itemHeight * 0.6) {
        const focused = props.expansion && document.activeElement
        updateView(currentScrollTop)
        // 回收焦点所在的行后，列表仍须能接收 Esc，且不能抢走外部焦点。
        if (focused && dom_scrollContainer.value.contains(focused)) {
          void nextTick(() => {
            if (!focused.isConnected && document.activeElement === document.body) dom_scrollContainer.value?.focus({ preventScroll: true })
          })
        }
      }
      emit('scroll', event)
    }

    const scrollTo = (scrollTop, animate = false, onScrollEnd) => {
      if (onScrollEnd) {
        void new Promise(resolve => {
          if (cancelScroll) {
            cancelScroll(resolve)
          } else {
            resolve()
          }
        }).then(() => {
          if (animate) {
            isAutoScrolling = true
            scrollToValue = scrollTop
            cancelScroll = handleScroll(dom_scrollContainer.value, scrollTop, 300, () => {
              cancelScroll = null
              isAutoScrolling = false
              onScrollEnd(true)
            }, () => {
              cancelScroll = null
              isAutoScrolling = false
              onScrollEnd('canceled')
            })
          } else {
            dom_scrollContainer.value.scrollTop = scrollTop
          }
        })
      } else {
        dom_scrollContainer.value.scrollTo({
          top: scrollTop,
          behavior: animate ? 'smooth' : 'instant',
        })
      }
    }

    const scrollToIndex = (index, offset = 0, animate = false, onScrollEnd) => {
      scrollTo(Math.max(itemTop(index) + offset, 0), animate, onScrollEnd)
    }

    const getScrollTop = () => {
      return isAutoScrolling ? scrollToValue : dom_scrollContainer.value.scrollTop
    }

    const observer = new ResizeObserver(() => { updateView() })

    const contentStyle = computed(() => {
      const style = {
        display: 'block',
        height: itemTop(props.list.length) + 'px',
      }
      if (!props.expansion && isListScrollingRef.value) style['pointer-events'] = 'none'
      return style
    })

    const handleReset = list => {
      cachedList = Array(list.length)
      startIndex = -1
      endIndex = -1
      if (props.expansion) updateView()
      else if (cachedList.length) {
        void nextTick(() => {
          requestAnimationFrame(() => {
            updateView()
          })
        })
      } else {
        views.value = []
      }
    }
    watch([() => props.expansion, () => props.itemHeight], ([next, height], [previous, oldHeight]) => {
      const container = dom_scrollContainer.value
      if (!container) return
      const resized = height !== oldHeight
      if (!resized && (!next || (next.index === previous?.index && next.height === previous.height))) return

      // 由虚拟列表统一补偿滚动，容器禁用浏览器的二次锚定。展开区也按整行计高。
      const keepExpansion = resized && next?.index === previous?.index
      let top = (keepExpansion ? container.scrollTop : collapsedOffset(container.scrollTop, previous, oldHeight)) * height / oldHeight
      if (!keepExpansion && next?.height) {
        const row = next.index * height
        const min = row + height + next.height - container.clientHeight
        top = Math.min(row, Math.max(top, min))
      }
      cachedList = Array(props.list.length)
      startIndex = -1
      updateView(top)
      void nextTick(() => { if (dom_scrollContainer.value) scrollTo(top) })
    })
    watch(() => props.list, (list) => {
      handleReset(list)
    })

    onMounted(() => {
      dom_scrollContainer.value.addEventListener('scroll', onScroll, {
        capture: false,
        passive: true,
      })
      cachedList = Array(props.list.length)
      startIndex = -1
      endIndex = -1

      if (props.list.length) {
        void nextTick(() => {
          requestAnimationFrame(() => {
            console.log('updateView')
            updateView()
          })
        })
      }
      observer.observe(dom_scrollContainer.value)
    })
    onBeforeUnmount(() => {
      dom_scrollContainer.value.removeEventListener('scroll', onScroll)
      observer.disconnect()
      if (cancelScroll) cancelScroll()
    })

    return {
      views,
      dom_scrollContainer,
      contentStyle,
      scrollTo,
      scrollToIndex,
      getScrollTop,
      // 跨页面返回时展开区已收起，按歌曲行数恢复，兼容不同的窗口密度。
      getRowPosition: () => collapsedOffset(getScrollTop()) / props.itemHeight,
      scrollToRowPosition: position => { scrollTo(position * props.itemHeight) },
    }
  },
}
</script>

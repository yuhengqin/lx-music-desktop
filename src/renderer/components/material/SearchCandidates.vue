<template>
  <div :class="$style.popup">
    <div id="search-options" ref="options" class="scroll" :class="$style.options" tabindex="-1" @mouseleave="selectedId = undefined">
      <!-- 只有可见候选属于列表，标题旁的操作和每个标签的删除按钮独立参与 Tab 导航。 -->
      <div id="search-listbox" role="listbox" :aria-label="$t('search')">
        <div
          v-for="group in sections" :key="group.key" role="group" :aria-labelledby="'search-group-' + group.key"
          :aria-owns="group.visible.map(entry => entry.id).join(' ')"
        />
      </div>
      <section v-for="group in sections" :key="group.key" :class="$style.section">
        <div :class="$style.heading">
          <span v-show="!group.confirming" :id="'search-group-' + group.key">{{ group.label }}</span>
          <div v-if="group.confirming" :class="$style.confirm" role="group" :aria-label="$t('history_clear_prompt')" @keydown.esc.stop.prevent="returnToInput">
            <span>{{ $t('history_clear_prompt') }}</span>
            <button type="button" :class="$style.danger" @click="clearHistory">{{ $t('history_clear_short') }}</button>
            <button ref="cancelButtons" type="button" @click="returnToInput">{{ $t('btn_cancel') }}</button>
          </div>
          <template v-else>
            <button
              v-if="group.key === 'history' && canExpand"
              type="button" :aria-expanded="showAll" aria-controls="search-history" @click="toggleHistory"
            >
              {{ $t(showAll ? 'history_collapse' : 'history_expand') }}
              <svg viewBox="0 0 16 16" aria-hidden="true" :class="{ [$style.up]: showAll }"><path d="m4 6 4 4 4-4" /></svg>
            </button>
            <button v-if="clearHistoryVisible && group.key === clearGroup" type="button" :class="$style.clear" :aria-label="$t('history_clear')" @click="askClear">
              {{ $t(group.key === 'history' ? 'history_clear_short' : 'history_clear') }}
            </button>
          </template>
        </div>
        <div v-if="group.key === 'history'" :class="{ [$style.collapsed]: !showAll }">
          <div id="search-history" :class="$style.chips">
            <div
              v-for="entry in group.items" :key="entry.item.text" :class="[$style.chip, { [$style.hidden]: entry.hidden }]"
              @contextmenu.prevent="remove(entry.item)"
            >
              <div
                :id="entry.id" :role="entry.hidden ? undefined : 'option'" :aria-selected="selectedId === entry.id"
                :class="$style.keyword" @mousemove="selectedId = entry.id" @click="select(entry.item)"
              >
                <span :class="$style.text">{{ entry.item.text }}</span>
              </div>
              <button
                type="button" :class="$style.remove" :aria-label="$t('history_remove', { text: entry.item.text })"
                @click="remove(entry.item)"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
              </button>
            </div>
          </div>
        </div>
        <template v-else>
          <div
            v-for="(entry, index) in group.items" :id="entry.id" :key="entry.id" role="option"
            :aria-selected="selectedId === entry.id" :class="$style.row"
            @mousemove="selectedId = entry.id" @click="select(entry.item)"
          >
            <span v-if="group.key === 'hot'" aria-hidden="true" :class="[$style.rank, { [$style.top]: index < 3 }]">{{ index + 1 }}</span>
            <span :class="$style.text">{{ entry.item.text }}</span>
            <small v-if="entry.item.meta">{{ entry.item.meta }}</small>
          </div>
        </template>
      </section>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from '@common/utils/vueTools'

/** @typedef {import('@renderer/utils/searchCandidates').SearchCandidateGroup & { label: string }} CandidateGroup */

const props = defineProps({
  groups: {
    /** @type {import('vue').PropType<CandidateGroup[]>} */
    type: Array,
    required: true,
  },
  clearHistoryVisible: Boolean,
})
const emit = defineEmits(['select', 'remove', 'clear-history', 'focus-input'])
const options = ref(null)
const selectedId = ref()
const showAll = ref(false)
const limit = ref(Infinity)
const confirming = ref(false)
const cancelButtons = ref([])

const history = computed(() => props.groups.find(group => group.key === 'history'))
const canExpand = computed(() => history.value?.items.length > limit.value)
// 唯一历史词与「上次搜索」相同时，仍保留管理入口。
const clearGroup = computed(() => history.value ? 'history' : 'previous')
const sections = computed(() => props.groups.map(group => {
  const items = group.items.map((item, index) => ({
    id: 'search-option-' + group.key + '-' + index,
    item,
    hidden: group.key === 'history' && !showAll.value && index >= limit.value,
  }))
  return { ...group, items, visible: items.filter(entry => !entry.hidden), confirming: confirming.value && group.key === clearGroup.value }
}))
const entries = computed(() => sections.value.flatMap(group => group.visible))

// 保留所有标签的排版，按实际换行位置确定前两行，长词、字号和宽度变化都能重新计算。
const measureHistory = () => {
  const chips = options.value?.querySelector('#search-history')
  if (!chips) return
  const rows = new Set()
  const thirdRow = Array.from(chips.children).findIndex(el => rows.add(el.offsetTop).size > 2)
  limit.value = thirdRow < 0 ? Infinity : thirdRow
  if (!canExpand.value) showAll.value = false
}
const observer = new ResizeObserver(measureHistory)
const observeHistory = () => {
  observer.disconnect()
  const chips = options.value.querySelector('#search-history')
  if (!chips) {
    showAll.value = false
    confirming.value = false
    limit.value = Infinity
    return
  }
  observer.observe(chips)
  measureHistory()
}
onMounted(observeHistory)
onBeforeUnmount(() => { observer.disconnect() })
watch(history, observeHistory, { flush: 'post' })
watch(entries, list => {
  if (!list.some(entry => entry.id === selectedId.value)) selectedId.value = undefined
})
watch(() => props.groups, (groups, previous) => {
  if (groups[0].key !== previous[0].key || groups[0].key === 'tips') {
    selectedId.value = undefined
    options.value.scrollTop = 0
  }
})

const resetSelection = () => {
  selectedId.value = undefined
  confirming.value = false
}
const toggleHistory = () => {
  showAll.value = !showAll.value
  resetSelection()
  emit('focus-input')
}
const askClear = () => {
  emit('focus-input')
  selectedId.value = undefined
  confirming.value = true
  // 原清空按钮所在位置改为取消，避免双击直接清空。
  void nextTick(() => cancelButtons.value[0]?.focus())
}
const returnToInput = () => {
  resetSelection()
  emit('focus-input')
}
const clearHistory = () => {
  returnToInput()
  emit('clear-history')
}
const remove = item => {
  returnToInput()
  emit('remove', item)
}
const select = item => {
  returnToInput()
  emit('select', item)
}

const handleKey = event => {
  const list = entries.value
  const index = list.findIndex(entry => entry.id === selectedId.value)
  let next
  switch (event.key) {
    case 'Enter':
      if (index < 0) return false
      select(list[index].item)
      return true
    case 'ArrowDown': next = (index + 1) % list.length; break
    case 'ArrowUp': next = index <= 0 ? list.length - 1 : index - 1; break
    case 'Home': next = 0; break
    case 'End': next = list.length - 1; break
    default: return false
  }
  selectedId.value = list[next].id
  options.value.querySelector('#' + selectedId.value).scrollIntoView({ block: 'nearest' })
  return true
}

defineExpose({ handleKey, selectedId, resetSelection })
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.popup {
  --muted: color-mix(in srgb, var(--color-font) 74%, var(--color-content-background));
  --accent: color-mix(in srgb, var(--color-primary) 55%, var(--color-font));
  position: absolute;
  top: calc(100% + 6px);
  z-index: 20;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  font-size: @font-body;
  color: var(--color-font);
  background-color: var(--color-content-background);
  border: 1px solid color-mix(in srgb, var(--color-font) 9%, transparent);
  border-radius: 10px;
  box-shadow: 0 6px 22px rgba(0, 0, 0, .16);
  overflow: hidden;

  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 24px;
    padding: 0 6px;
    border: none;
    border-radius: 5px;
    font: inherit;
    color: var(--muted);
    background: transparent;
    cursor: pointer;
    &:hover, &:focus-visible {
      color: var(--accent);
      background: var(--color-primary-alpha-900);
    }
  }
  svg {
    width: 14px;
    height: 14px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.6;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
}
.options {
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px;
  scrollbar-gutter: stable;
  outline: none;
}
.section + .section {
  margin-top: 16px;
}
.heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 4px;
  min-height: 24px;
  font-size: @font-secondary;
  > span {
    margin-right: auto;
    font-weight: 600;
  }
  .up { transform: rotate(180deg); }
  .clear { margin-left: 4px; }
  .confirm {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    width: 100%;
    span { margin-right: auto; }
    .danger { color: color-mix(in srgb, #dc4949 75%, var(--color-font)); }
  }
}
.row {
  display: flex;
  align-items: center;
  gap: 9px;
  min-height: 36px;
  padding: 0 6px;
  margin: 0 -6px;
  cursor: pointer;
  border-radius: 6px;
  &[aria-selected=true] {
    background-color: var(--color-primary-alpha-900);
    color: var(--accent);
  }
  &:has(small) {
    flex-wrap: wrap;
    gap: 3px 9px;
  }
  small {
    flex: none;
    max-width: 100%;
    font-size: @font-caption;
    color: var(--muted);
    .mixin-ellipsis-1();
  }
}
.text {
  min-width: 0;
  flex: auto;
  line-height: 1.4;
  .mixin-ellipsis-1();
}
.rank {
  flex: none;
  width: 14px;
  color: var(--muted);
  text-align: center;
  font-variant-numeric: tabular-nums;
  &.top {
    font-weight: 600;
    color: var(--accent);
  }
}
@chipHeight: 30px;
@chipGap: 8px;
.collapsed {
  max-height: (2 * @chipHeight + @chipGap);
  overflow: clip;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: @chipGap;
}
.chip {
  position: relative;
  max-width: 100%;
  &.hidden { visibility: hidden; }
  .keyword {
    display: flex;
    min-width: 22px;
    text-align: center;
    align-items: center;
    height: @chipHeight;
    padding: 0 18px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--color-font) 6%, transparent);
    cursor: pointer;
  }
  .remove {
    position: absolute;
    top: 3px;
    right: 1px;
    width: 24px;
    height: 24px;
    padding: 0;
    border-radius: 50%;
    opacity: 0;
    pointer-events: none;
  }
  &:hover, &:focus-within, &:has([aria-selected=true]) {
    .keyword {
      color: var(--accent);
      background: var(--color-primary-alpha-800);
    }
  }
  &:hover, &:focus-within {
    .keyword { padding: 0 26px 0 10px; }
    .remove {
      opacity: 1;
      pointer-events: auto;
    }
  }
}
</style>

<template>
  <material-modal :show="show" :bg-close="bgClose" :teleport="teleport" max-width="70%" :min-width="musicList ? '280px' : '200px'" @close="handleClose">
    <main :class="$style.main">
      <h2 v-if="musicList">{{ $t(isMove ? 'list_add__multiple_title_move' : 'list_add__multiple_title_add', { num: songs.length }) }}</h2>
      <h2 v-else>{{ $t(isMove ? 'list_add__title_first_move' : 'list_add__title_first_add') }}&nbsp;<span :class="$style.name">{{ songs[0]?.name }}</span>&nbsp;{{ $t('list_add__title_last') }}</h2>
      <div class="scroll" :class="$style.btnContent">
        <base-btn
          v-for="item in lists" :key="item.id" :class="[$style.btn, $style.target]"
          :disabled="checking || closing || pending.has(item.id) || existing.has(item.id)"
          :aria-busy="pending.has(item.id) || undefined"
          :aria-label="existing.has(item.id) ? item.name : $t(buttonLabel, { name: item.name })"
          :aria-description="existing.has(item.id) ? $t('list__collected') : undefined"
          @click="handleClick(item.id)"
        >
          <svg v-if="existing.has(item.id)" aria-hidden="true" viewBox="0 0 24 24"><use xlink:href="#icon-collected" /></svg>
          <span>{{ item.name }}</span>
        </base-btn>
        <base-btn :class="[$style.btn, $style.newList, isEditing ? $style.editing : null]" :aria-label="$t('lists__new_list_btn')" @click="handleEditing">
          <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" viewBox="0 0 42 42" space="preserve">
            <use xlink:href="#icon-addTo" />
          </svg>
          <base-input ref="newListInput" :class="$style.newListInput" :value="newListName" :placeholder="$t('lists__new_list_input')" @keyup.enter="handleSaveList($event)" @blur="handleSaveList($event)" />
        </base-btn>
        <span v-for="i in spaceNum" :key="i" :class="$style.btn" />
      </div>
    </main>
  </material-modal>
</template>

<script>
import { computed, watch, ref, shallowRef, toRaw } from '@common/utils/vueTools'
import { collectionNotice, defaultList, loveList, userLists } from '@renderer/store/list/state'
import { addListMusics, moveListMusics, createUserList, getMusicExistListIds } from '@renderer/store/list/action'
import { isStalePlaylistError } from '@renderer/store/list/playlistQuery'
import useKeyDown from '@renderer/utils/compositions/useKeyDown'
import { useI18n } from '@root/lang'
import { dialog } from '@renderer/plugins/Dialog'

/** @typedef {LX.Music.MusicInfo | LX.Download.ListItem} Music */

export default {
  props: {
    show: {
      type: Boolean,
      default: false,
    },
    musicInfo: {
      /** @type {import('vue').PropType<Music>} */
      type: Object,
      default: null,
    },
    musicList: {
      /** @type {import('vue').PropType<Music[]>} */
      type: Array,
      default: null,
    },
    bgClose: {
      type: Boolean,
      default: true,
    },
    excludeListId: {
      type: Array,
      default() {
        return []
      },
    },
    // listName: {
    //   type: String,
    //   default: '',
    // },
    fromListId: {
      type: String,
      default: null,
    },
    expectedRevision: {
      type: String,
      default: undefined,
    },
    isMove: {
      type: Boolean,
      default: false,
    },
    teleport: {
      type: String,
      default: '#root',
    },
  },
  emits: ['update:show', 'confirm'],
  setup(props, { emit }) {
    const keyModDown = useKeyDown('mod')
    const t = useI18n()
    const lists = computed(() => [
      { ...defaultList, name: t(defaultList.name) },
      { ...loveList, name: t(loveList.name) },
      ...userLists,
    ].filter(list => !props.excludeListId.includes(list.id)))
    const buttonLabel = computed(() => props.musicList
      ? props.isMove ? 'list_add__multiple_btn_title_move' : 'list_add__multiple_btn_title'
      : props.isMove ? 'list_add__btn_title_move' : 'list_add__btn_title')

    /** @type {import('vue').ShallowRef<LX.Music.MusicInfo[]>} */
    const songs = shallowRef([])
    /** @type {import('vue').Ref<InstanceType<typeof import('../base/Input.vue').default> | null>} */
    const newListInput = ref(null)
    const existing = ref(new Set())
    const pending = ref(new Set())
    const checking = ref(false)
    const closing = ref(false)
    /** @type {{ id: string, revision?: string } | undefined} */
    let origin
    // 打开时固定收藏对象，避免播放切歌或上一轮查询返回时改动当前选择。
    watch(() => props.show, show => {
      if (!show) return
      closing.value = false
      origin = props.isMove ? { id: props.fromListId, revision: props.expectedRevision } : undefined
      collectionNotice.value = undefined
      const selection = props.musicList ?? (props.musicInfo ? [props.musicInfo] : [])
      songs.value = selection.map(item => toRaw('progress' in item ? item.metadata.musicInfo : item))
      existing.value = new Set()
      pending.value = new Set()
    })
    // 选择期间可能创建或同步新列表，单曲的收录标记需要随目标列表刷新。
    watch(() => props.show && songs.value.length === 1 ? lists.value : null, async(targets, _, cleanup) => {
      checking.value = !!targets
      if (!targets) return
      let current = true
      cleanup(() => { current = false })
      try {
        const ids = await getMusicExistListIds(songs.value[0].id)
        if (current) existing.value = new Set(ids)
      } catch (error) {
        if (!current) return
        console.warn('读取歌曲所在列表失败', error)
        emit('update:show', false)
        await dialog(t('list_add__check_failed'))
      } finally {
        if (current) checking.value = false
      }
    })

    const handleClick = async(id) => {
      const selection = songs.value
      const saving = pending.value
      if (!selection.length || checking.value || closing.value || saving.has(id) || existing.value.has(id)) return
      const move = origin
      const keepOpen = keyModDown.value && !move
      closing.value = !keepOpen
      saving.add(id)
      try {
        if (move) await moveListMusics(move.id, id, selection, undefined, move.revision)
        else await addListMusics(id, selection)
      } catch (error) {
        console.warn('保存歌曲到列表失败', error)
        if (!props.show || songs.value !== selection) return
        closing.value = false
        if (isStalePlaylistError(error)) {
          emit('update:show', false)
          await dialog(t('lists__uncollect_changed'))
          return
        }
        await dialog(t(move ? 'list_add__move_failed' : 'list__collect_failed'))
        return
      } finally {
        saving.delete(id)
      }
      if (!props.show || songs.value !== selection) return
      existing.value.add(id)
      if (!move) collectionNotice.value = { message: selection.length === 1 ? 'list_add__success' : 'list_add__multiple_success' }
      if (keepOpen) return
      emit('update:show', false)
      if (props.musicList) emit('confirm')
    }

    return { lists, songs, checking, closing, pending, existing, buttonLabel, handleClick, newListInput }
  },
  data() {
    return {
      isEditing: false,
      newListName: '',
      rowNum: 3,
    }
  },
  computed: {
    spaceNum() {
      return this.lists.length < 2 ? 0 : (this.rowNum - this.lists.length % this.rowNum - 1)
    },
  },
  mounted() {
    window.addEventListener('resize', this.handleResize)
    this.handleResize()
  },
  beforeUnmount() {
    window.removeEventListener('resize', this.handleResize)
  },
  methods: {
    handleResize() {
      const width = window.innerWidth
      this.rowNum = width < 1920
        ? 3
        : width < 2560
          ? 4
          : width < 3840 ? 5 : 6
    },
    handleClose() {
      this.$emit('update:show', false)
    },
    handleEditing() {
      if (this.isEditing) return
      this.isEditing = true
      this.$nextTick(() => this.newListInput?.focus())
    },
    async handleSaveList(event) {
      let name = event.target.value
      this.newListName = event.target.value = ''
      this.isEditing = false
      if (!name || (
        userLists.some(l => l.name == name) && !(await dialog.confirm(window.i18n.t('list_duplicate_tip'))))
      ) return
      void createUserList({ name })
    },
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.main {
  // padding: 15px 0;
  // max-width: 70%;
  // min-width: 200px;
  display: flex;
  flex-flow: column nowrap;
  justify-content: center;
  min-height: 0;
  // max-height: 100%;
  // overflow: hidden;
  h2 {
    font-size: 18px;
    font-weight: 600;
    overflow-wrap: anywhere;
    overflow-y: auto;
    max-height: 25vh;
    color: var(--color-font);
    line-height: 26px;
    text-align: center;
    padding: 24px;
  }
}

.name {
  color: var(--color-primary);
}

.btnContent {
  flex: auto;
  max-height: 100%;
  padding-right: 15px;
  display: flex;
  flex-flow: row wrap;
  justify-content: space-evenly;
}

@item-width: (100% / 3);
.btn {
  position: relative;
  box-sizing: border-box;
  margin-left: 15px;
  margin-bottom: 15px;
  height: 36px;
  line-height: 36px;
  padding: 0 10px !important;
  width: calc(@item-width - 15px);
  min-width: 160px;
  .mixin-ellipsis-1();
}

.btn.target {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  span { .mixin-ellipsis-1(); }
  svg { flex: none; width: 17px; height: 17px; }
  &[aria-description] { opacity: .8; }
  &[aria-busy=true] { cursor: progress; }
}

.newList {
  border: 1px dashed var(--color-primary-font-hover);
  // background-color: var(--color-main-background);
  color: var(--color-primary-font-hover);
  opacity: .7;

  svg {
    height: 18px;
    margin-top: 9px;
  }

  &.editing {
    opacity: 1;

    svg {
      display: none;
    }
    .newListInput {
      display: block;
    }
  }
}
.newListInput {
  position: absolute;
  left: 0;
  top: 0;
  width: 100%;
  height: 34px;
  line-height: 34px;
  background: none !important;
  font-size: 14px;
  text-align: center;
  font-family: inherit;
  box-sizing: border-box;
  padding: 0 10px;
  border-radius: 0;
  display: none;
}

@item-width2: (100% / 4);
@media (min-width: 1920px){
  .btn {
    width: calc(@item-width2 - 15px);
  }
}
@item-width3: (100% / 5);
@media (min-width: 2560px){
  .btn {
    width: calc(@item-width3 - 15px);
  }
}
@item-width4: (100% / 6);
@media (min-width: 3840px){
  .btn {
    width: calc(@item-width4 - 15px);
  }
}

</style>

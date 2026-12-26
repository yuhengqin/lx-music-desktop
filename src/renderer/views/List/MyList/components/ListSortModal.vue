<template>
  <material-modal :show="visible" teleport="#view" bg-close @close="closeModal">
    <main class="scroll" :class="$style.main">
      <div :class="$style.header">
        <h2>{{ listName }}</h2>
      </div>
      <section>
        <h3 :class="$style.title">{{ $t('list_sort_modal_by_field') }}</h3>
        <ul :class="$style.list">
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_field_name" v-model="sortField" name="list_sort_modal_field" :aria-label="$t('list_sort_modal_by_name')"
              need="need" value="name" :disabled="disabledSortFislds" :label="$t('list_sort_modal_by_name')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_field_singer" v-model="sortField" name="list_sort_modal_field"
              need="need" value="singer" :disabled="disabledSortFislds" :label="$t('list_sort_modal_by_singer')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_field_album" v-model="sortField" name="list_sort_modal_field"
              need="need" value="albumName" :disabled="disabledSortFislds" :label="$t('list_sort_modal_by_album')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_field_time" v-model="sortField" name="list_sort_modal_field"
              need="need" value="interval" :disabled="disabledSortFislds" :label="$t('list_sort_modal_by_time')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_field_source" v-model="sortField" name="list_sort_modal_field"
              need="need" value="source" :disabled="disabledSortFislds" :label="$t('list_sort_modal_by_source')"
            />
          </li>
        </ul>
      </section>
      <section>
        <h3 :class="$style.title">{{ $t('list_sort_modal_by_type') }}</h3>
        <ul :class="$style.list">
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_type_up" v-model="sortType" name="list_sort_modal_type"
              need="need" value="up" :label="$t('list_sort_modal_by_up')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_type_down" v-model="sortType" name="list_sort_modal_type"
              need="need" value="down" :label="$t('list_sort_modal_by_down')"
            />
          </li>
          <li :class="$style.listItem">
            <base-checkbox
              id="list_sort_modal_type_random" v-model="sortType" name="list_sort_modal_type"
              need="need" value="random" :label="$t('list_sort_modal_by_random')"
            />
          </li>
        </ul>
      </section>
      <div :class="$style.footer">
        <base-btn :class="$style.btn" @click="closeModal">{{ $t('btn_cancel') }}</base-btn>
        <base-btn :class="$style.btn" :disabled="sorting" @click="handleSort">{{ $t(sorting ? 'loading' : 'btn_confirm') }}</base-btn>
      </div>
    </main>
  </material-modal>
</template>

<script>
import { ref, computed, watch } from '@common/utils/vueTools'
import { dialog } from '@renderer/plugins/Dialog'
import { isStalePlaylistError } from '@renderer/store/list/playlistQuery'
import { getListMusics, updateListMusicsPosition } from '@renderer/store/list/action'
import { useI18n } from '@root/lang'
import { LIST_IDS } from '@common/constants'


export default {
  props: {
    visible: {
      type: Boolean,
      default: false,
    },
    readSummaries: {
      type: /** @type {import('vue').PropType<typeof import('../../MusicList/playlistPages').readPlaylistSummaries>} */ (Function),
      default: null,
    },
    listInfo: { // { id: '', name: '' }
      type: Object,
      required: true,
    },
  },
  emits: ['update:visible'],
  setup(props, { emit }) {
    const t = useI18n()
    /** @type {import('vue').Ref<import('@renderer/worker/main/list').SortFieldName | ''>} */
    const sortField = ref('')
    /** @type {import('vue').Ref<import('@renderer/worker/main/list').SortFieldType | ''>} */
    const sortType = ref('')
    const sorting = ref(false)
    let pendingSort
    const cancelSort = () => {
      pendingSort = null
      sorting.value = false
    }
    const closeModal = () => {
      cancelSort()
      emit('update:visible', false)
    }
    watch([() => props.visible, () => props.listInfo.id], ([visible], _, onCleanup) => {
      if (!visible) return
      sortField.value = ''
      sortType.value = ''
      onCleanup(cancelSort)
    }, { immediate: true, flush: 'sync' })
    const handleSort = async() => {
      const type = sortType.value
      if (sorting.value || !props.visible || !type || (!sortField.value && type !== 'random')) return
      const request = { listId: props.listInfo.id, type, field: sortField.value }
      pendingSort = request
      sorting.value = true
      const current = () => pendingSort === request
      try {
        const snapshot = await props.readSummaries?.(request.listId, current)
        if (!current()) return
        const list = snapshot?.list ?? [...await getListMusics(request.listId)]
        if (!current()) return
        const sorted = await window.lx.worker.main.sortListMusicInfo(list, request.type, request.field, window.i18n.locale)
        if (!current()) return
        if (sorted.length) {
          await updateListMusicsPosition({
            listId: request.listId, position: 0, ids: sorted.map(m => m.id), expectedRevision: snapshot?.revision,
          })
        }
        if (current()) closeModal()
      } catch (error) {
        if (current()) {
          console.warn('歌单排序失败', error)
          void dialog(t(isStalePlaylistError(error) ? 'lists__uncollect_changed' : 'refresh__failed'))
        }
      } finally {
        if (current()) cancelSort()
      }
    }

    const listName = computed(() => {
      switch (props.listInfo.id) {
        case LIST_IDS.DEFAULT:
          return t(props.listInfo.name)
        case LIST_IDS.LOVE:
          return t(props.listInfo.name)
        default:
          return props.listInfo.name
      }
    })

    const disabledSortFislds = computed(() => {
      return sortType.value == 'random'
    })

    return {
      sorting,
      sortField,
      sortType,
      disabledSortFislds,
      closeModal,
      handleSort,
      listName,
    }
  },
}
</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.header {
  flex: none;
  padding: 15px;
  text-align: center;
  h2 {
    color: var(--color-font);
    word-break: break-all;
  }
}

.main {
  padding: 0 15px;
  width: 360px;
  display: flex;
  flex-flow: column nowrap;
  min-height: 0;
  // max-height: 100%;
  // overflow: hidden;
}
.title {
  font-size: 14px;
  color: var(--color-font-label);
  padding: 10px 0 8px;
}
.list {
  display: flex;
  flex-flow: row wrap;
  font-size: 14px;
}
.listItem {
  width: (100% / 2);
  padding-left: 10px;
  margin-bottom: 8px;
  box-sizing: border-box;
}
.footer {
  margin: 20px 0 15px auto;
}
.btn {
  // box-sizing: border-box;
  // margin-left: 15px;
  // margin-bottom: 15px;
  // height: 36px;
  // line-height: 36px;
  // padding: 0 10px !important;
  min-width: 70px;
  // .mixin-ellipsis-1();

  +.btn {
    margin-left: 10px;
  }
}


</style>

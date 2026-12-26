<template>
  <Modal
    :show="visible" :close-btn="false" :teleport="teleport"
    :role="alternateButtonText ? 'dialog' : undefined" :aria-modal="alternateButtonText ? 'true' : undefined" :aria-label="dialogLabel || undefined"
    @close="handleCancel" @after-enter="focusChoice" @after-leave="afterLeave" @keydown="handleChoiceKeydown"
  >
    <main v-if="alternateDescription && confirmDescription" class="scroll" :class="[$style.main, $style.choices]">
      <h2>{{ dialogLabel }}</h2>
      <dl>
        <dt>{{ alternateButtonText }}</dt>
        <dd>{{ alternateDescription }}</dd>
        <dt>{{ confirmBtnText }}</dt>
        <dd>{{ confirmDescription }}</dd>
      </dl>
      <p v-if="message">{{ message }}</p>
    </main>
    <main v-else class="scroll" :class="[$style.main, { 'select': selection }]">{{ message }}</main>
    <footer :class="[$style.footer, { [$style.choiceFooter]: alternateButtonText }]">
      <Btn v-if="showCancel" ref="cancel" data-lx-dismiss :class="$style.btn" @click="handleCancel">{{ cancelBtnText }}</Btn>
      <Btn v-if="alternateButtonText" ref="alternate" :class="$style.btn" @click="handleAlternate">{{ alternateButtonText }}</Btn>
      <Btn ref="confirm" :class="$style.btn" :primary="!!alternateButtonText" @click="handleComfirm">{{ confirmBtnText }}</Btn>
    </footer>
  </Modal>
</template>

<script>
import Modal from '@renderer/components/material/Modal.vue'
import Btn from '@renderer/components/base/Btn.vue'
import { useI18n } from '@renderer/plugins/i18n'
import { computed, shallowRef } from '@common/utils/vueTools'

/** @typedef {import('vue').ShallowRef<{ $el: HTMLButtonElement } | null>} ButtonRef */

export default {
  components: {
    Modal,
    Btn,
  },
  props: {
    afterLeave: {
      type: Function,
      default: () => {},
    },
  },
  setup() {
    const t = useI18n()
    /** @type {ButtonRef} */
    const cancel = shallowRef(null)
    /** @type {ButtonRef} */
    const confirm = shallowRef(null)

    const defaultBtnTexts = computed(() => {
      return {
        confirm: t('confirm_button_text'),
        cancel: t('cancel_button_text'),
      }
    })

    return {
      cancel,
      confirm,
      defaultBtnTexts,
    }
  },
  data() {
    return {
      visible: false,
      message: '',
      showCancel: false,
      cancelButtonText: '',
      confirmButtonText: '',
      alternateButtonText: '',
      confirmDescription: '',
      alternateDescription: '',
      dialogLabel: '',
      teleport: '#root',
      selection: false,
    }
  },
  computed: {
    cancelBtnText() {
      return this.cancelButtonText || this.defaultBtnTexts.cancel
    },
    confirmBtnText() {
      return this.confirmButtonText || this.defaultBtnTexts.confirm
    },
  },
  beforeUnmount() {
    const el = this.$el
    el.parentNode.removeChild(el)
  },
  methods: {
    handleCancel() {
    },
    handleComfirm() {
    },
    handleAlternate() {
    },
    focusChoice() {
      if (this.visible && this.alternateButtonText) this.confirm?.$el.focus()
    },
    handleChoiceKeydown(event) {
      if (!this.alternateButtonText) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        this.handleCancel()
      } else if (event.key === 'Tab') {
        const first = this.cancel?.$el
        const last = this.confirm?.$el
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first?.focus()
        }
      }
    },
  },
}
</script>

<style lang="less" module>

.main {
  flex: auto;
  min-height: 40px;
  padding: 24px 24px 0;
  font-size: 14px;
  // max-width: 320px;
  min-width: 220px;
  line-height: 1.5;
  white-space: pre-line;
}

.choices {
  padding-top: 16px;
  max-width: 460px;
  overflow-wrap: anywhere;
  h2 {
    margin: 0 0 16px;
    font-size: 16px;
    font-weight: 600;
    color: var(--color-font);
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 8px 12px;
    margin: 0;
  }
  dt { font-weight: 600; color: var(--color-font); }
  dd { margin: 0; }
  p { margin: 16px 0 0; text-wrap: balance; }
}

.footer {
  flex: none;
  padding: 16px 24px 24px;
  display: flex;
  flex-flow: row nowrap;
  justify-content: flex-end;
  gap: 15px;
}
.choiceFooter {
  flex-wrap: wrap;
}
</style>

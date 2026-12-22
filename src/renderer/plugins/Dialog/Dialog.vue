<template>
  <Modal
    :show="visible" :close-btn="false" :teleport="teleport"
    :role="alternateButtonText ? 'dialog' : undefined" :aria-modal="alternateButtonText ? 'true' : undefined" :aria-label="dialogLabel || undefined"
    @close="handleCancel" @after-enter="focusChoice" @after-leave="afterLeave" @keydown="handleChoiceKeydown"
  >
    <main class="scroll" :class="[$style.main, { 'select': selection }]">{{ message }}</main>
    <footer :class="[$style.footer, { [$style.choiceFooter]: alternateButtonText }]">
      <Btn v-if="showCancel" ref="cancel" :class="$style.btn" @click="handleCancel">{{ cancelBtnText }}</Btn>
      <Btn v-if="alternateButtonText" ref="alternate" :class="$style.btn" @click="handleAlternate">{{ alternateButtonText }}</Btn>
      <Btn ref="confirm" :class="$style.btn" :primary="!!alternateButtonText" @click="handleComfirm">{{ confirmBtnText }}</Btn>
    </footer>
  </Modal>
</template>

<script>
import Modal from '@renderer/components/material/Modal.vue'
import Btn from '@renderer/components/base/Btn.vue'
import { useI18n } from '@renderer/plugins/i18n'
import { computed } from '@common/utils/vueTools'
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

    const defaultBtnTexts = computed(() => {
      return {
        confirm: t('confirm_button_text'),
        cancel: t('cancel_button_text'),
      }
    })

    return {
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
      if (this.visible && this.alternateButtonText) this.$refs.confirm?.$el.focus()
    },
    handleChoiceKeydown(event) {
      if (!this.alternateButtonText) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        this.handleCancel()
      } else if (event.key === 'Tab') {
        const first = this.$refs.cancel?.$el
        const last = this.$refs.confirm?.$el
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

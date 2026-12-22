<template>
  <material-modal
    :show="show" :close-btn="closeBtn" :width="width" max-width="92%" max-height="92%"
    role="dialog" aria-modal="true" :aria-label="title"
    @close="emit('close')" @after-enter="focus" @after-leave="restore"
  >
    <section ref="panel" :class="$style.dialog" tabindex="-1">
      <slot />
    </section>
  </material-modal>
</template>

<script setup>
import { ref, watch, onBeforeUnmount } from '@common/utils/vueTools'

const props = defineProps({ show: Boolean, closeBtn: Boolean, title: { type: String, required: true }, width: { type: String, required: true } })
const emit = defineEmits(['close'])
const panel = ref(null)
let previous
const buttons = () => [...panel.value.closest('[role="dialog"]').querySelectorAll('button:enabled, [tabindex="0"]:not(:disabled)')].filter(el => el.offsetWidth)
const focus = () => {
  if (props.show && panel.value) (buttons()[0] ?? panel.value).focus()
}
const keys = event => {
  if (!props.show || !panel.value) return
  const top = [...document.querySelectorAll('#root > [data-lx-modal]')].at(-1)
  if (!top?.contains(panel.value)) return
  if (event.key === 'Escape') {
    event.stopImmediatePropagation()
    event.preventDefault()
    emit('close')
  } else if (event.key === 'Tab') {
    const list = buttons()
    const index = list.indexOf(document.activeElement)
    if (index < 0 || (event.shiftKey ? index === 0 : index === list.length - 1)) {
      event.preventDefault()
      ;(list.at(event.shiftKey ? -1 : 0) ?? panel.value).focus()
    }
  }
}
const restore = () => {
  window.removeEventListener('keydown', keys, true)
  if (previous?.isConnected) previous.focus()
  previous = null
}
watch(() => props.show, show => {
  if (show) {
    previous = document.activeElement
    window.addEventListener('keydown', keys, true)
  }
})
onBeforeUnmount(restore)
</script>

<style lang="less" module>
.dialog {
  display: flex;
  flex-flow: column;
  min-height: 0;
  padding: 12px 24px 24px;
  gap: 12px;
  line-height: 1.45;
  overflow: auto;
  overflow-wrap: anywhere;
  h3 { font-size: 18px; font-weight: 600; }
  button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
}
</style>

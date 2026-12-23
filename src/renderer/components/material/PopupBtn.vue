<template>
  <div ref="dom_btn" :class="$style.content" @click="handleShowPopup" @mouseenter="handlMsEnter" @mouseleave="handlMsLeave">
    <slot />
    <base-popup v-model:visible="visible" :btn-el="dom_btn" @mouseenter="handlMsEnter" @mouseleave="handlMsLeave">
      <slot name="content" />
    </base-popup>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from '@common/utils/vueTools'
import { usePopupEscape } from '@renderer/utils/compositions/usePopupEscape'

const visible = ref(false)
let keyboardOpen = false
watch(visible, show => {
  if (!show) keyboardOpen = false
})
const dom_btn = ref<HTMLElement | null>(null)

const handleShowPopup = (evt: MouseEvent) => {
  if (visible.value) {
    evt.stopPropagation()
    handlMsLeave()
  } else handlMsEnter()
  // setTimeout(() => {
  //   // if (!)
  //   visible.value = !visible.value
  // }, 50)
}

let timeout: number | null = null
const handlMsEnter = () => {
  if (timeout) {
    clearTimeout(timeout)
    timeout = null
  }
  if (visible.value) return
  timeout = setTimeout(() => {
    visible.value = true
  }, 100) as unknown as number
}
const handlMsLeave = () => {
  if (timeout) {
    clearTimeout(timeout)
    timeout = null
  }
  if (!visible.value || keyboardOpen) return
  timeout = setTimeout(() => {
    timeout = null
    visible.value = false
  }, 100) as unknown as number
}

const hide = () => {
  if (timeout) clearTimeout(timeout)
  visible.value = false
}
usePopupEscape(visible, hide)

defineExpose({
  visible,
  show() {
    keyboardOpen = true
    if (timeout) clearTimeout(timeout)
    visible.value = true
  },
  hide,
})

</script>


<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.content {
  position: relative;
  display: inline-block;
}

</style>

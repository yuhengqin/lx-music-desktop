import { computed, ref, shallowRef } from '@common/utils/vueTools'
import type { Session, Original } from '@renderer/core/player/heartQueue'

export const session = shallowRef<Session | null>(null)
export const exiting = shallowRef<Original | null>(null)
export const starting = ref(false)
export const restoring = ref(false)
export const deferredOwner = ref<string>()
export const preparing = computed(() => starting.value || restoring.value)

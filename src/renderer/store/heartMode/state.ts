import { ref, shallowRef } from '@common/utils/vueTools'
import type { Session, Original } from '@renderer/core/player/heartQueue'

export const session = shallowRef<Session | null>(null)
export const exiting = shallowRef<Original | null>(null)
export const preparing = ref(false)
export const queueOpen = ref(false)

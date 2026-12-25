import { watch } from '@common/utils/vueTools'
import { canUseAdvancedAudio, setMaxOutputChannelCount } from '@renderer/plugins/player'

import { appSetting } from '@renderer/store/setting'

export default () => {
  watch(() => canUseAdvancedAudio() && appSetting['player.isMaxOutputChannelCount'], setMaxOutputChannelCount, { immediate: true })
}


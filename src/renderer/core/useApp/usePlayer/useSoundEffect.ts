import { onBeforeUnmount, watch } from '@common/utils/vueTools'
import {
  canUseAdvancedAudio,
  freqs,
  getAudioContext,
  getBiquadFilter,
  setConvolver,
  setPannerSoundR,
  setPannerSpeed,
  startPanner,
  stopPanner,
  setConvolverMainGain,
  setConvolverSendGain,
  setPitchShifter,
} from '@renderer/plugins/player'

import { isPlay } from '@renderer/store/player/state'
import { appSetting } from '@renderer/store/setting'

const cache = new Map<string, AudioBuffer>()
const loadBuffer = async(name: string) => new Promise<AudioBuffer>((resolve, reject) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require('@renderer/assets/medias/filters/' + name) as string
  if (cache.has(path)) {
    resolve(cache.get(path)!)
    return
  }
  // Load buffer asynchronously
  let request = new XMLHttpRequest()
  request.open('GET', path, true)
  request.responseType = 'arraybuffer'

  request.onload = function() {
    // Asynchronously decode the audio file data in request.response
    void getAudioContext().decodeAudioData(request.response, (buffer) => {
      if (!buffer) {
        reject(new Error('error decoding file data: ' + path))
        return
      }
      cache.set(path, buffer)
      resolve(buffer)
    },
    function(error) {
      reject(error)
      console.error('decodeAudioData error', error)
    })
  }

  request.onerror = function() {
    reject(new Error('XHR error'))
  }

  request.send()
})

export default () => {
  let isPlaying = isPlay.value
  const syncPanner = (playing: boolean) => {
    if (playing && canUseAdvancedAudio() && appSetting['player.soundEffect.panner.enable']) startPanner()
    else stopPanner()
  }
  const handlePlay = () => {
    isPlaying = true
    syncPanner(true)
  }
  const handlePause = () => {
    isPlaying = false
    stopPanner()
  }

  setPannerSoundR(appSetting['player.soundEffect.panner.soundR'] / 10)
  setPannerSpeed(2 * (appSetting['player.soundEffect.panner.speed'] / 10))
  syncPanner(isPlay.value)
  window.app_event.on('play', handlePlay)
  window.app_event.on('pause', handlePause)
  window.app_event.on('stop', handlePause)
  window.app_event.on('error', handlePause)
  onBeforeUnmount(() => {
    window.app_event.off('play', handlePlay)
    window.app_event.off('pause', handlePause)
    window.app_event.off('stop', handlePause)
    window.app_event.off('error', handlePause)
    stopPanner()
  })

  watch(() => canUseAdvancedAudio() && appSetting['player.soundEffect.panner.enable'], () => {
    syncPanner(isPlaying)
  })
  watch(() => appSetting['player.soundEffect.panner.soundR'], (soundR) => {
    setPannerSoundR(soundR / 10)
  })
  watch(() => appSetting['player.soundEffect.panner.speed'], (speed) => {
    setPannerSpeed(2 * (speed / 10))
  })
  watch(() => canUseAdvancedAudio() ? appSetting['player.soundEffect.convolution.fileName'] : '', (fileName, previous) => {
    if (!fileName) {
      if (previous && canUseAdvancedAudio()) setConvolver(null, 0, 0)
      return
    }
    // 增益可能与文件名同时更新，先准备好节点，再异步解码。
    getAudioContext()
    void loadBuffer(fileName).then((buffer) => {
      if (fileName !== appSetting['player.soundEffect.convolution.fileName']) return
      setConvolver(buffer, appSetting['player.soundEffect.convolution.mainGain'] / 10, appSetting['player.soundEffect.convolution.sendGain'] / 10)
    }).catch((error: unknown) => { console.error('Failed to load convolution', error) })
  }, { immediate: true })
  watch(() => appSetting['player.soundEffect.convolution.mainGain'], (mainGain) => {
    if (!canUseAdvancedAudio() || !appSetting['player.soundEffect.convolution.fileName']) return
    setConvolverMainGain(mainGain / 10)
  })
  watch(() => appSetting['player.soundEffect.convolution.sendGain'], (sendGain) => {
    if (!canUseAdvancedAudio() || !appSetting['player.soundEffect.convolution.fileName']) return
    setConvolverSendGain(sendGain / 10)
  })
  for (const freq of freqs) {
    watch(() => canUseAdvancedAudio() ? appSetting[`player.soundEffect.biquadFilter.hz${freq}`] : 0, (gain, previous) => {
      if (gain || previous) getBiquadFilter().get(`hz${freq}`)!.gain.value = gain
    }, { immediate: true })
  }
  watch(() => canUseAdvancedAudio() ? appSetting['player.soundEffect.pitchShifter.playbackRate'] : 1, (rate, previous) => {
    if (rate !== 1 || (previous != null && previous !== 1)) setPitchShifter(rate)
  }, { immediate: true })
}

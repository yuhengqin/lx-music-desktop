<template>
  <material-popup-btn ref="popup" :class="$style.btnContent">
    <button
      ref="trigger" type="button" :class="$style.btn" :aria-expanded="!!popup?.visible"
      :aria-label="isMute ? $t('player__volume_muted') : `${$t('player__volume')}${percent}%`"
      @wheel="handleWheel" @keydown.enter.stop.prevent="open" @keydown.space.stop.prevent="open" @keydown.down.stop.prevent="open"
    >
      <svg version="1.1" xmlns="http://www.w3.org/2000/svg" xlink="http://www.w3.org/1999/xlink" width="100%" viewBox="0 0 24 24" space="preserve">
        <use :xlink:href="icon" />
      </svg>
    </button>
    <template #content>
      <div ref="panel" :class="$style.setting" @keydown.esc.stop.prevent="close" @keydown.stop @keyup.stop @focusout="leave">
        <div :class="$style.info">
          <span>{{ percent }}%</span>
          <base-checkbox
            :id="detail ? 'detail__volume_mute' : 'player__volume_mute'"
            :model-value="isMute"
            :label="$t('player__volume_mute_label')"
            @update:model-value="saveVolumeIsMute($event)"
          />
        </div>
        <base-slider-bar
          :class="$style.slider" :value="volume" :min="0" :max="1" :step="0.01"
          role="slider" tabindex="0" :aria-label="$t('player__volume')" :aria-valuenow="percent"
          @change="handleUpdateVolume"
          @keydown.left.down.prevent="handleUpdateVolume(volume - 0.01)" @keydown.right.up.prevent="handleUpdateVolume(volume + 0.01)"
          @keydown.home.prevent="handleUpdateVolume(0)" @keydown.end.prevent="handleUpdateVolume(1)"
        />
      </div>
    </template>
  </material-popup-btn>
</template>

<script setup>
import { computed, nextTick, ref } from '@common/utils/vueTools'
import { saveVolumeIsMute } from '@renderer/store/setting'
import { volume, isMute } from '@renderer/store/player/volume'

defineProps({ detail: Boolean })

const popup = ref(null)
const trigger = ref(null)
const panel = ref(null)
const percent = computed(() => Math.round(volume.value * 100))
const open = async() => {
  popup.value.show()
  await nextTick()
  panel.value.querySelector('[role=slider]').focus({ preventScroll: true })
}
const close = () => {
  popup.value.hide()
  trigger.value.focus({ preventScroll: true })
}
const leave = event => {
  if (event.relatedTarget && !panel.value.contains(event.relatedTarget)) popup.value.hide()
}

const handleWheel = (event) => {
  window.app_event.setVolume(Math.round(volume.value * 100 + (-event.deltaY / 100 * 2)) / 100)
}

const handleUpdateVolume = (val) => {
  window.app_event.setVolume(Math.round(val * 100) / 100)
}

const icon = computed(() => {
  return isMute.value
    ? '#icon-volume-mute-outline'
    : volume.value == 0
      ? '#icon-volume-off-outline'
      : volume.value < 0.3
        ? '#icon-volume-low-outline'
        : volume.value < 0.7
          ? '#icon-volume-medium-outline'
          : '#icon-volume-high-outline'
})

</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';
.btnContent {
  flex: none;
  height: 100%;
}

.btn {
  position: relative;
  // color: var(--color-button-font);
  justify-content: center;
  align-items: center;
  transition: color @transition-normal;
  cursor: pointer;
  background-color: transparent;
  border: none;
  width: 24px;
  display: flex;
  flex-flow: column nowrap;
  padding: 0;

  svg {
    transition: opacity @transition-fast;
    opacity: .6;
    filter: drop-shadow(0 0 1px rgba(0, 0, 0, 0.2));
  }
  &:hover {
    svg {
      opacity: .9;
    }
  }
  &:active {
    svg {
      opacity: 1;
    }
  }
}

.setting {
  display: flex;
  flex-flow: column nowrap;
  padding: 2px 3px;
  gap: 8px;
  width: 140px;
  :focus-visible { outline: 2px solid var(--color-accent-text); outline-offset: 2px; opacity: 1; }
}

.info {
  display: flex;
  flex-flow: row nowrap;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
  span {
    line-height: 1.2;
  }
}

.slider {
  width: 100%;
}

</style>

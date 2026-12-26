<template lang="pug">
dt#hot_key {{ $t('setting__hot_key') }}
dd
  h3#hot_key_local_title {{ $t('setting__hot_key_local_title') }}
  div
    base-checkbox(id="setting_download_hotKeyLocal" v-model="current_hot_key.local.enable" :label="$t('setting__is_enable')" @change="handleHotKeySaveConfig")
  div(:class="$style.hotKeyContainer" :style="{ opacity: current_hot_key.local.enable ? 1 : .6 }")
    div(v-for="(item, index) in allHotKeys.local" :key="index" :class="$style.hotKeyItem")
      h4(:class="$style.hotKeyItemTitle") {{ hotKeyLabel(item.name) }}
      base-input(
        :class="$style.hotKeyItemInput" readonly :auto-paste="false"
        :placeholder="$t('setting__hot_key_unset_input')" :model-value="hotKeyValue(item.name, 'local')"
        @keyup.prevent
        @focus="handleHotKeyFocus(item.name, 'local')"
        @blur="handleHotKeyBlur(item, 'local')")
dd
  h3#hot_key_global_title {{ $t('setting__hot_key_global_title') }}
  div
    base-checkbox(id="setting_download_hotKeyGlobal" v-model="current_hot_key.global.enable" :label="$t('setting__is_enable')" @change="handleEnableHotKey")
  div(:class="$style.hotKeyContainer" :style="{ opacity: current_hot_key.global.enable ? 1 : .6 }")
    div(v-for="(item, index) in allHotKeys.global" :key="index" :class="$style.hotKeyItem")
      h4(:class="$style.hotKeyItemTitle") {{ hotKeyLabel(item.name) }}
      base-input(
        :class="[$style.hotKeyItemInput, hotKeyStatus.get(hotKeyConfig.global[item.name])?.status === false ? $style.hotKeyFailed : null]"
        :model-value="hotKeyValue(item.name, 'global')" :auto-paste="false" readonly :placeholder="$t('setting__hot_key_unset_input')"
        :aria-label="hotKeyLabel(item.name)"
        :aria-describedby="failedKeys[item.name] ? 'hot_key_error_' + item.name : undefined"
        @input.prevent
        @focus="handleHotKeyFocus(item.name, 'global')"
        @blur="handleHotKeyBlur(item, 'global')")
      .p.small(v-if="failedKeys[item.name]" :id="'hot_key_error_' + item.name" role="alert") {{ $t('setting__hot_key_register_failed', { key: failedKeys[item.name] }) }}
</template>

<script>
import { ref, computed, onBeforeUnmount, toRaw, shallowRef } from '@common/utils/vueTools'
import { allHotKeys, hotKeySetEnable, hotKeySetConfig, hotKeyGetStatus } from '@renderer/utils/ipc'
import { isMac } from '@common/utils'
import { useI18n } from '@renderer/plugins/i18n'
import { isMessageKey } from '@root/lang'


const formatHotKeyName = (name) => {
  if (name.includes('arrow')) {
    name = name.replace(/arrow(left|right|up|down)/, s => {
      switch (s) {
        case 'arrowleft': return '←'
        case 'arrowright': return '→'
        case 'arrowup': return '↑'
        case 'arrowdown': return '↓'
      }
    })
  }
  if (name.includes('mod')) name = name.replace('mod', isMac ? 'Command' : 'Ctrl')
  name = name.replace(/(\+|^)[a-z]/g, l => l.toUpperCase())
  if (name.length > 1) name = name.replace(/\+/g, ' + ')
  return name
}

export default {
  name: 'SettingHotKey',
  setup() {
    const t = useI18n()
    const hotKeyLabel = (name) => {
      const key = 'setting__hot_key_' + name
      return isMessageKey(key) ? t(key) : key
    }
    const current_hot_key = ref(window.lx.appHotKeyConfig)
    const hotKeyConfig = computed(() => {
      const config = { local: {}, global: {} }
      for (const [type, group] of Object.entries(current_hot_key.value)) {
        for (const [key, info] of Object.entries(group.keys)) {
          if (info.name) config[type][info.name] = key
        }
      }
      return config
    })
    const hotKeyStatus = shallowRef(new Map())
    const failedKeys = ref({})
    const editing = ref(null)

    const hotKeyValue = (name, type) => {
      const edit = editing.value
      if (edit?.name == name && edit.type == type) {
        return edit.key == null ? t('setting__hot_key_tip_input') : formatHotKeyName(edit.key)
      }
      return formatHotKeyName(hotKeyConfig.value[type][name] || '')
    }

    const handleHotKeyFocus = async(name, type) => {
      editing.value = { name, type, key: null }
      window.lx.isEditingHotKey = true
      if (type == 'global') failedKeys.value[name] = ''
      await hotKeySetEnable(false)
    }

    const handleKeyDown = ({ event, key, type }) => {
      if (!event || event.repeat || type == 'up' || !editing.value) return
      event.preventDefault()
      editing.value.key = key == 'delete' || key == 'backspace' ? '' : key
    }

    const registerHotKey = async(key, info) => {
      try {
        if (await hotKeySetConfig({ action: 'register', data: { key, info } })) return true
      } catch (error) {
        console.error(error)
      }
      failedKeys.value[info.name] = formatHotKeyName(key)
      return false
    }

    const updateHotKey = async(info, type, key) => {
      const originKey = hotKeyConfig.value[type][info.name]
      if (key == null || key == (originKey || '')) return
      const config = current_hot_key.value
      if (type == 'global' && key && config.global.enable && !await registerHotKey(key, info)) return

      let unregisterKey = type == 'global' ? originKey : null
      if (originKey) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete config[type].keys[originKey]
      }
      if (key) {
        const otherType = type == 'global' ? 'local' : 'global'
        if (config[otherType].keys[key]) {
          if (otherType == 'global') unregisterKey = key
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete config[otherType].keys[key]
        }
        config[type].keys[key] = info
      }

      if (unregisterKey && config.global.enable) {
        try {
          await hotKeySetConfig({ action: 'unregister', data: unregisterKey })
        } catch (error) {
          console.error(error)
        }
      }
      await handleHotKeySaveConfig()
    }

    const handleHotKeyBlur = async(info, type) => {
      const key = editing.value?.key
      editing.value = null
      window.lx.isEditingHotKey = false
      await hotKeySetEnable(true)
      await updateHotKey(info, type, key)
      await getHotKeyStatus()
    }

    const handleHotKeySaveConfig = async() => {
      await hotKeySetConfig({
        action: 'config',
        data: toRaw(current_hot_key.value),
      })
    }
    const handleEnableHotKey = async() => {
      await hotKeySetConfig({
        action: 'enable',
        data: current_hot_key.value.global.enable,
      })
      await handleHotKeySaveConfig()
      await getHotKeyStatus()
    }
    const getHotKeyStatus = async() => {
      hotKeyStatus.value = await hotKeyGetStatus()
    }

    void getHotKeyStatus()

    window.app_event.on('keyDown', handleKeyDown)

    onBeforeUnmount(() => {
      window.app_event.off('keyDown', handleKeyDown)
      if (editing.value) {
        window.lx.isEditingHotKey = false
        void hotKeySetEnable(true)
      }
    })

    return {
      allHotKeys,
      current_hot_key,
      hotKeyConfig,
      hotKeyStatus,
      handleHotKeyFocus,
      handleHotKeyBlur,
      handleEnableHotKey,
      hotKeyValue,
      hotKeyLabel,
      failedKeys,
      handleHotKeySaveConfig,
    }
  },
}
</script>

<style lang="less" module>
@import '@renderer/assets/styles/layout.less';

.hotKeyContainer {
  display: flex;
  flex-flow: row wrap;
  // margin-top: -15px;
  margin-bottom: 15px;
  transition: opacity @transition-normal;
}
.hotKeyItem {
  width: 30%;
  padding-right: 35px;
  margin-top: 15px;
  box-sizing: border-box;
}
.hotKeyItemTitle {
  .mixin-ellipsis-1();
  padding-bottom: 5px;
  color: var(--color-font-label);
  font-size: 12px;
}
.hotKeyItemInput {
  width: 100%;
  box-sizing: border-box;
  // font-family: monospace;
  &:focus {
    background-color: var(--color-primary-background-active);
    text-decoration: none;
  }
  &::placeholder {
    color: var(--color-200) !important;
  }
}
.hotKeyFailed {
  text-decoration: line-through;
}

// .delLine {
//   position: relative;
//   &:before {
//     display: block;
//     height: 1px;
//     position: absolute;
//     width: 110%;
//     content: ' ';
//     left: 0;
//     background-color: #000;
//     transform: rotate(-24deg);
//     transform-origin: 0;
//     top: 83%;
//     z-index: 1;
//   }
//   &:after {
//     display: block;
//     height: 1px;
//     position: absolute;
//     width: 110%;
//     content: ' ';
//     left: 0;
//     background-color: #000;
//     transform: rotate(23deg);
//     transform-origin: 0px;
//     top: 2px;
//     z-index: 1;
//   }
// }

</style>

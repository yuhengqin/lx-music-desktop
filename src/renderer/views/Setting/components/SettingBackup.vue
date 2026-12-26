<template lang="pug">
dt#backup {{ $t('setting__backup') }}
dd
  h3#backup_part {{ $t('setting__backup_part') }}
  div
    base-btn.btn.gap-left(min @click="handleImportPlayList") {{ $t('setting__backup_part_import_list') }}
    base-btn.btn.gap-left(min @click="handleExportPlayList") {{ $t('setting__backup_part_export_list') }}
    base-btn.btn.gap-left(min @click="handleImportSetting") {{ $t('setting__backup_part_import_setting') }}
    base-btn.btn.gap-left(min @click="handleExportSetting") {{ $t('setting__backup_part_export_setting') }}
dd
  h3#backup_all {{ $t('setting__backup_all') }}
  div
    base-btn.btn.gap-left(min @click="handleImportAllData") {{ $t('setting__backup_all_import') }}
    base-btn.btn.gap-left(min @click="handleExportAllData") {{ $t('setting__backup_all_export') }}
dd
  h3#backup_other {{ $t('setting__backup_other') }}
  div
    base-btn.btn.gap-left(min @click="handleExportPlayListToText") {{ $t('setting__backup_other_export_list_text') }}
    base-btn.btn.gap-left(min @click="handleExportPlayListToCsv") {{ $t('setting__backup_other_export_list_csv') }}
</template>

<script setup lang="ts">
import { openSaveDir, showSelectDialog, updateSetting } from '@renderer/utils/ipc'
import { dialog } from '@renderer/plugins/Dialog'
import { useI18n } from '@renderer/plugins/i18n'
import { getBackupLists, restoreLists, useBackup } from '@renderer/utils/backup'
import { appSetting } from '@renderer/store/setting'

const t = useI18n()
const { run, read, saveFile } = useBackup()
const options = {
  lists: { file: 'lx_list.lxmc', type: 'playList_v2', load: 'setting__backup_part_import_list_desc', save: 'setting__backup_part_export_list_desc' },
  settings: { file: 'lx_setting_v2.lxmc', type: 'setting_v2', load: 'setting__backup_part_import_setting_desc', save: 'setting__backup_part_export_setting_desc' },
  all: { file: 'lx_datas_v2.lxmc', type: 'allData_v2', load: 'setting__backup_all_import_desc', save: 'setting__backup_all_export_desc' },
} as const

const importBackup = async(kind: keyof typeof options) => run('import', async() => {
  const result = await showSelectDialog({
    title: t(options[kind].load),
    properties: ['openFile'],
    filters: [
      { name: 'LX Music', extensions: ['json', 'lxmc'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  })
  if (result.canceled || !result.filePaths[0]) return
  const data = await read(result.filePaths[0], kind)
  if (!data) return
  if (data.lists) {
    if (!await dialog.confirm({
      message: t('setting__backup_part_import_list_confirm'),
      cancelButtonText: t('cancel_button_text'),
      confirmButtonText: t('confirm_button_text'),
    })) return
    await restoreLists({ lists: data.lists })
  }
  if (data.settings) {
    try {
      await updateSetting(data.settings)
    } catch (error) {
      if (!data.lists) throw error
      await dialog(t('backup_settings_failed'))
    }
  }
})

const exportBackup = async(kind: keyof typeof options) => run('export', async() => {
  const { file, type, save } = options[kind]
  const result = await openSaveDir({ title: t(save), defaultPath: file, properties: ['showOverwriteConfirmation'] })
  if (result.canceled || !result.filePath) return
  const backup = kind === 'all'
    ? { type, setting: { ...appSetting }, playList: await getBackupLists() }
    : { type, data: kind === 'lists' ? await getBackupLists() : { ...appSetting } }
  await saveFile(result.filePath, async path => window.lx.worker.main.saveLxConfigFile(path, backup))
})

const exportText = async(extension: 'csv' | 'txt') => run('export', async() => {
  const merge = await dialog.confirm({
    message: t('setting__backup_other_export_list_text_confirm'),
    cancelButtonText: t('cancel_button_text'),
    confirmButtonText: t('confirm_button_text'),
  })
  const title = t('setting__backup_other_export_dir')
  let output
  if (merge) {
    const result = await openSaveDir({ title, defaultPath: `lx_list_all.${extension}`, properties: ['showOverwriteConfirmation'] })
    if (result.canceled || !result.filePath) return
    output = result.filePath
  } else {
    const result = await showSelectDialog({ title, properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return
    output = result.filePaths[0]
  }
  const lists = await getBackupLists()
  if (extension === 'csv') {
    const header = `${t('music_name')},${t('music_singer')},${t('music_album')}\n`
    await saveFile(output, async path => window.lx.worker.main.exportPlayListToCSV(path, lists, merge, header))
  } else await saveFile(output, async path => window.lx.worker.main.exportPlayListToText(path, lists, merge))
})

const handleImportPlayList = async() => importBackup('lists')
const handleExportPlayList = async() => exportBackup('lists')
const handleImportSetting = async() => importBackup('settings')
const handleExportSetting = async() => exportBackup('settings')
const handleImportAllData = async() => importBackup('all')
const handleExportAllData = async() => exportBackup('all')
const handleExportPlayListToText = async() => exportText('txt')
const handleExportPlayListToCsv = async() => exportText('csv')
</script>

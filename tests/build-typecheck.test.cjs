const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.join(__dirname, '..')

test('typecheck 检查两个渲染进程中未被导入的 Vue 脚本、HTML 和 Pug 模板', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-typecheck-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  for (const name of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(root, name), path.join(dir, name))
  }
  for (const project of ['main', 'renderer', 'renderer-lyric']) {
    const source = path.join(dir, 'src', project)
    fs.mkdirSync(source, { recursive: true })
    fs.copyFileSync(path.join(root, 'src', project, 'tsconfig.json'), path.join(source, 'tsconfig.json'))
    fs.writeFileSync(path.join(source, 'index.ts'), 'export const version: number = 1\n')
  }
  const check = () => {
    const result = spawnSync('npm run --silent typecheck', { cwd: dir, shell: true, encoding: 'utf8' })
    if (result.error) throw result.error
    assert.equal(result.signal, null)
    return { status: result.status, output: result.stdout + result.stderr }
  }

  for (const project of ['renderer', 'renderer-lyric']) {
    const component = path.join(dir, 'src', project, 'Count.vue')
    const pug = path.join(dir, 'src', project, 'Label.vue')
    fs.writeFileSync(component, `<script setup lang="ts">
const count: number = "wrong"
</script>
<template>{{ count.toUpperCase() }}</template>`)
    fs.writeFileSync(pug, `<script>
// @ts-check
export default { setup: () => ({ count: 1 }) }
</script>
<template lang="pug">
span {{ count.toUpperCase() }}
</template>`)
    const result = check()
    assert.notEqual(result.status, 0, project)
    assert.match(result.output, /Count\.vue\(2,\d+\): error TS2322/)
    assert.match(result.output, /Count\.vue\(4,\d+\): error TS2339/)
    assert.match(result.output, /Label\.vue\(6,\d+\): error TS2339/)
    fs.writeFileSync(component, fs.readFileSync(component, 'utf8').replace('"wrong"', '1').replace('toUpperCase', 'toFixed'))
    fs.writeFileSync(pug, fs.readFileSync(pug, 'utf8').replace('toUpperCase', 'toFixed'))
  }
  const result = check()
  assert.equal(result.status, 0, result.output)
})

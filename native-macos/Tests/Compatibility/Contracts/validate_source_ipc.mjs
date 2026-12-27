import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { toOldMusicInfo } from '../../../../src/common/utils/tools.ts'

const load = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'))
const song = load('legacy-music.json')[1]
const { request, response } = load('legacy-source.json')
const { request: domain, outcome, expiresAt } = load('source-result.json')
const { info, source, action } = request.data
// 旧 IPC 的 undefined 属性在 JSON 样本中省略。
assert.deepEqual(info.musicInfo, JSON.parse(JSON.stringify(toOldMusicInfo(song))))
assert.equal(Number(info.musicInfo.songmid), 2)
assert.equal(info.type, '128k')
assert.equal(info.musicInfo._types[info.type].hash, domain.target.qualityHash)
assert.equal(info.musicInfo.types.find(item => item.type === info.type).hash, domain.target.qualityHash)
assert.equal(info.musicInfo.hash, domain.target.hash)
assert.equal(source, song.source)
assert.equal(action, domain.action)
assert.equal(request.requestKey, domain.requestId)
assert.deepEqual(response, {
  data: { requestKey: request.requestKey, result: { source, action, data: { type: info.type, url: outcome.musicUrl.url } } },
  status: true,
})
assert.equal(expiresAt, null)
console.log('旧版 toOldMusicInfo、IPC 取址字段和响应映射通过')

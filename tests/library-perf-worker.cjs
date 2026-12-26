// 使用与 Database Worker 相同的 Node + Comlink 传输路径，所有读取均指向基准的临时库。
const assert = require('node:assert/strict')
const { workerData, parentPort } = require('node:worker_threads')
const Comlink = require('comlink')
const nodeEndpoint = require('comlink/dist/umd/node-adapter')
const { init, getDB, close } = require('@main/worker/dbService/db')
const { DB_VERSION } = require('@main/worker/dbService/tables')
const lists = require('@main/worker/dbService/modules/list')
const { queries } = require('./library-perf-fixture.cjs')

const { tmpDir, list } = workerData
assert.equal(init(tmpDir), true)
const { read } = queries(getDB(), list)
// 同一套夹具也能复制到 v6 基线运行，基线没有分页业务入口。
const queryPlaylist = DB_VERSION === '6' ? undefined : require('@main/worker/dbService/modules/playlistQueries').queryPlaylist
Comlink.expose({
  ready: () => DB_VERSION,
  full: () => lists.getListMusics(list.id),
  sqlFirst100: () => read.first100().map(({ meta, ...row }) => ({ ...row, meta: JSON.parse(meta) })),
  sqlOrderedIds: read.orderedIds,
  queryPlaylist,
  close,
}, nodeEndpoint(parentPort))

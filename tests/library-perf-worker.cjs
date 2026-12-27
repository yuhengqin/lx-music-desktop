// 使用与 Database Worker 相同的 Node + Comlink 传输路径，所有读取均指向基准的临时库。
const assert = require('node:assert/strict')
const { workerData, parentPort } = require('node:worker_threads')

// 仅 --b0-stages 在生产 DB Worker 入口前加载。按 Comlink 的 id 配对，耗时在本线程内计算。
function traceQueries() {
  const starts = new Map()
  parentPort.on('message', ({ type, path, id }) => {
    if (type === 'APPLY' && path[0] === 'queryPlaylist') starts.set(id, performance.now())
  })
  const send = parentPort.postMessage.bind(parentPort)
  parentPort.postMessage = (reply, ...args) => {
    const start = starts.get(reply.id)
    if (start != null) {
      starts.delete(reply.id)
      if (reply.type === 'RAW') reply.value.b0Trace = { requestId: reply.id, workerMs: performance.now() - start }
    }
    return send(reply, ...args)
  }
}

if (workerData?.b0Trace) {
  traceQueries()
} else {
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
}

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { once } = require('node:events')
const worker = require('@renderer/worker/download/download')
const getFileVersion = require('@common/utils/musicMeta/fileVersion')

const fileName = '同名.mp3'
const bytes = Buffer.alloc(4096, 0x41)
const other = Buffer.alloc(4096, 0x42)
const original = Buffer.from('原来的文件')
const setup = async(t, respond) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-download-'))
  const server = http.createServer(respond)
  const tasks = []
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async() => {
    for (const task of tasks) await worker.removeTask(task.id)
    server.close()
    server.closeAllConnections()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    target: path.join(dir, fileName),
    task(id = 'a') {
      const task = {
        id,
        isComplate: false,
        downloaded: 0,
        total: 0,
        progress: 0,
        status: 'pause',
        metadata: { fileName, filePath: path.join(dir, fileName), url: `http://127.0.0.1:${server.address().port}/${id}` },
      }
      tasks.push(task)
      return task
    },
  }
}

const start = (task, dir, skip = true) => {
  const progress = Promise.withResolvers()
  const refresh = Promise.withResolvers()
  const done = Promise.withResolvers()
  const actions = []
  const ready = worker.startTask(task, dir, skip, action => {
    actions.push(action)
    if (action.action === 'progress') progress.resolve(action.data)
    if (action.action === 'refreshUrl') refresh.resolve()
    if (action.action === 'complete' || action.action === 'error') done.resolve(action)
  })
  return { ready, actions, done: done.promise, progress: progress.promise, refresh: refresh.promise }
}

const reply = (res, data, offset = 0) => {
  res.writeHead(offset ? 206 : 200, {
    'content-length': data.length - offset,
    ...(offset ? { 'content-range': `bytes ${offset}-${data.length - 1}/${data.length}` } : {}),
  })
  res.end(data.subarray(offset))
}

const sendPartial = res => {
  res.writeHead(200, { 'content-length': bytes.length })
  res.write(bytes.subarray(0, 2048))
}

// 保留真实的调度、进度与暂停流程，在 worker 和写库边界复制数据，避免共享对象掩盖漏存字段。
const runInStore = async(t, item, dir, online = {}) => {
  const { downloadList } = require('@renderer/store/download/state')
  const stub = (name, exports) => {
    const key = require.resolve(name)
    const previous = require.cache[key]
    require.cache[key] = { exports, loaded: true }
    t.after(() => {
      if (previous) require.cache[key] = previous
      else delete require.cache[key]
    })
  }
  const running = Promise.withResolvers()
  let saved = item
  stub('@renderer/store/setting', { appSetting: { 'download.maxDownloadNum': 1, 'download.skipExistFile': true, 'download.isEmbedPic': !!online.getPicUrl } })
  stub('@renderer/store/index', { proxy: {} })
  stub('@renderer/store/download/utils', { buildSavePath: () => dir })
  stub('@renderer/core/music/online', online)
  stub('@renderer/utils', require('@common/utils/common'))
  stub('@renderer/worker/utils', { proxyCallback: callback => callback })
  stub('@renderer/utils/ipc', {
    downloadTasksGet: async() => [structuredClone(saved)],
    downloadTasksUpdate: async list => { saved = structuredClone(list[0]) },
  })
  const download = {
    ...worker,
    writeMeta: require('@renderer/worker/download/common').writeMeta,
    startTask: (info, path, skip, callback) => worker.startTask(structuredClone(info), path, skip, event => {
      callback(structuredClone(event))
      if (event.action === 'progress' && event.data.downloaded) running.resolve(saved)
    }),
  }
  global.window = {
    i18n: { t: key => key },
    lx: { worker: { download } },
  }
  const store = require('@renderer/store/download/action')
  t.after(() => {
    downloadList.splice(0)
    delete require.cache[require.resolve('@renderer/store/download/action')]
    delete global.window
  })
  const [current] = await store.getDownloadList()
  await store.startDownloadTasks([current])
  return {
    current,
    running: running.promise,
    resume: () => store.startDownloadTasks([current]),
    async pause() {
      await store.pauseDownloadTasks([current])
      return saved
    },
  }
}

for (const replaced of [true, false]) {
  test('等待封面地址期间只允许给本次下载的成品写标签，替换=' + replaced, { timeout: 5000 }, async t => {
    const { dir, task, target } = await setup(t, (req, res) => reply(res, bytes))
    const lookup = Promise.withResolvers()
    const item = task()
    item.metadata.quality = '320k'
    item.metadata.musicInfo = { name: '新歌', singer: '歌手', meta: { albumName: '专辑' } }
    const writes = []
    t.mock.method(require('@common/utils/musicMeta'), 'setMeta', (file, patch) => {
      writes.push([file, patch.title])
    })
    await runInStore(t, item, dir, {
      getPicUrl: async() => {
        if (replaced) {
          fs.writeFileSync(target + '.other', other)
          fs.renameSync(target + '.other', target)
        }
        lookup.resolve()
        return null
      },
    })
    await lookup.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes, replaced ? [] : [[target, '新歌']])
  })
}

test('硬链接首次清理失败，重试成功后仍给本次成品写入标签', { timeout: 5000 }, async t => {
  const audio = Buffer.alloc(417 * 3)
  for (let i = 0; i < audio.length; i += 417) audio.writeUInt32BE(0xfffb9000, i)
  const { dir, task, target } = await setup(t, (req, res) => reply(res, audio))
  const item = task()
  item.metadata.quality = '320k'
  item.metadata.musicInfo = { name: '新歌', singer: '歌手', meta: { albumName: '专辑' } }
  const cleaned = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  const unlink = fs.promises.unlink
  let attempts = 0
  t.mock.method(fs.promises, 'unlink', async file => {
    if (++attempts === 1) throw Object.assign(new Error('临时文件被占用'), { code: 'EPERM' })
    await unlink(file)
    cleaned.resolve()
  })
  // 等封面地址返回时，释放任务已删掉额外的硬链接，成品的 ctime 随之更新。
  let writing
  t.mock.method(require('@common/utils/musicMeta'), 'setMeta', (file, patch) => {
    writing = require('@common/utils/musicMeta/mp3Meta')(file, patch)
  })
  const { current } = await runInStore(t, item, dir, {
    getPicUrl: async() => {
      await cleaned.promise
      lookup.resolve()
      return null
    },
  })
  await lookup.promise
  await new Promise(resolve => setImmediate(resolve))
  await writing
  assert.equal(current.status, 'completed')
  assert.equal(attempts, 2)
  assert.equal((await require('music-metadata/node').parseFile(target)).common.title, '新歌')
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

for (const operation of ['移除', '续传']) {
  test(`运行中退出后用已保存的进度重启${operation}`, { timeout: 5000 }, async t => {
    const ranges = []
    const { dir, task, target } = await setup(t, (req, res) => {
      ranges.push(req.headers.range)
      if (ranges.length === 1) return sendPartial(res)
      reply(res, bytes, Number(req.headers.range.match(/bytes=(\d+)/)[1]))
    })
    const store = await runInStore(t, task(), dir)
    const restored = await store.running
    await store.pause()
    assert.equal(typeof restored.metadata.fileIdentity.temp, 'string')
    if (operation === '移除') {
      await worker.removeTask(restored.id, restored.metadata)
      assert.deepEqual(ranges, ['bytes=0-'])
      assert.equal(fs.existsSync(target), false)
    } else {
      assert.equal((await start(restored, dir).done).action, 'complete')
      assert.deepEqual(ranges, ['bytes=0-', 'bytes=2038-'])
      assert.deepEqual(fs.readFileSync(target), bytes)
    }
    assert.equal(fs.existsSync(restored.metadata.tempPath), false)
  })
}

for (const skip of [true, false]) {
  test(`并发同名任务只有一项写入 4096 字节，冲突不互相清理，跳过同名=${skip}`, { timeout: 5000 }, async t => {
    const pending = Promise.withResolvers()
    const { dir, task, target } = await setup(t, async(req, res) => {
      await pending.promise
      reply(res, req.url === '/a' ? bytes : other)
    })
    const a = start(task('a'), dir, skip)
    const b = start(task('b'), dir, skip)
    await Promise.all([a.ready, b.ready])
    pending.resolve()
    const result = await Promise.all([a.done, b.done])
    assert.deepEqual(result.map(action => action.action).sort(), ['complete', 'error'])
    assert.equal(result.find(action => action.action === 'error').data.error, 'download_status_error_check_path_exist')
    assert.deepEqual(fs.readFileSync(target), result[0].action === 'complete' ? bytes : other)
    assert.deepEqual(fs.readdirSync(dir), [fileName])
  })
}

test('跳过已有文件时不发起请求，也不创建临时文件或改写成品', { timeout: 5000 }, async t => {
  let requests = 0
  const { dir, task, target } = await setup(t, (req, res) => {
    requests++
    reply(res, bytes)
  })
  fs.writeFileSync(target, original)
  const result = await start(task(), dir, true).done
  assert.equal(result.data?.error, 'download_status_error_check_path_exist')
  assert.equal(requests, 0)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
  assert.deepEqual(fs.readFileSync(target), original)
})

test('旧版续传不认领历史路径和新目录的同名短文件，移除时也不删除它们', { timeout: 5000 }, async t => {
  let requests = 0
  const { dir, task, target } = await setup(t, (req, res) => {
    requests++
    reply(res, bytes)
  })
  const item = task()
  item.downloaded = 2048
  item.total = bytes.length
  const nextDir = path.join(dir, '新目录')
  fs.mkdirSync(nextDir)
  const nextFile = path.join(nextDir, fileName)
  fs.writeFileSync(target, other)
  fs.writeFileSync(nextFile, original)
  const result = await start(item, nextDir).done
  await worker.removeTask(item.id, item.metadata)
  assert.equal(result.data?.error, 'download_status_error_check_path_exist')
  assert.deepEqual(fs.readFileSync(target), other)
  assert.deepEqual(fs.readFileSync(nextFile), original)
  assert.equal(requests, 0)
})

for (const scenario of ['续传', '416', '尾块不符', '忽略 Range']) {
  test(`暂停后改目录，${scenario} 只操作自己的临时文件`, { timeout: 6000 }, async t => {
    const ranges = []
    const { dir, task, target } = await setup(t, (req, res) => {
      ranges.push(req.headers.range)
      if (ranges.length === 1) return sendPartial(res)
      const offset = Number(req.headers.range?.match(/bytes=(\d+)/)?.[1] ?? 0)
      if (offset && scenario === '416') return res.writeHead(416).end()
      if (scenario === '忽略 Range') return reply(res, other)
      reply(res, scenario === '续传' ? bytes : other, offset)
    })
    const item = task()
    const run = start(item, dir)
    assert.equal((await run.progress).downloaded, 2048)
    await worker.pauseTask(item.id)
    assert.equal(fs.existsSync(target), false)
    assert.deepEqual(fs.readFileSync(item.metadata.tempPath), bytes.subarray(0, 2048))
    const nextDir = path.join(dir, '新目录')
    fs.mkdirSync(nextDir)
    const nextFile = path.join(nextDir, fileName)
    fs.writeFileSync(nextFile, original)
    const resumed = start(structuredClone(item), nextDir)
    assert.equal((await resumed.done).action, 'complete')
    assert.equal(ranges[1], 'bytes=2038-')
    assert.deepEqual(fs.readFileSync(target), scenario === '续传' ? bytes : other)
    assert.deepEqual(fs.readFileSync(nextFile), original)
    assert.deepEqual(fs.readdirSync(dir).sort(), [fileName, '新目录'].sort())
  })
}

test('416 截断后等待新响应时暂停，列表和写库进度与临时文件一样为零', { timeout: 5000 }, async t => {
  const ranges = []
  const waiting = Promise.withResolvers()
  const { dir, task } = await setup(t, (req, res) => {
    ranges.push(req.headers.range)
    if (ranges.length === 1) return sendPartial(res)
    if (ranges.length === 2) return res.writeHead(416).end()
    waiting.resolve()
  })
  const store = await runInStore(t, task(), dir)
  await store.running
  const partial = await store.pause()
  assert.equal(partial.progress, 50)
  await store.resume()
  await waiting.promise
  const saved = await store.pause()
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=2038-', 'bytes=0-'])
  assert.equal(fs.statSync(saved.metadata.tempPath).size, 0)
  for (const item of [store.current, saved]) {
    assert.equal(item.status, 'pause')
    assert.equal(item.downloaded, 0)
    assert.equal(item.progress, 0)
  }
})

test('允许覆盖时失败保留原文件，终止重试后清理临时文件并释放目标', { timeout: 6000 }, async t => {
  const { dir, task, target } = await setup(t, (req, res) => {
    if (req.url === '/a') return res.writeHead(416).end()
    reply(res, other)
  })
  fs.writeFileSync(target, original)
  assert.equal((await start(task('a'), dir, false).done).action, 'error')
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
  assert.equal((await start(task('b'), dir, false).done).action, 'complete')
  assert.deepEqual(fs.readFileSync(target), other)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

for (const publish of ['重命名', '硬链接', '独占复制']) {
  test(`${publish}提交前临时文件反复从 4096 字节截断到 7 字节，重试耗尽后只清理临时文件`, { timeout: 8000 }, async t => {
    const { dir, task, target } = await setup(t, (req, res) => reply(res, bytes))
    const item = task()
    const overwrite = publish === '重命名'
    if (overwrite) fs.writeFileSync(target, original)
    let truncations = 0
    const truncate = file => {
      if (file !== item.metadata.tempPath || fs.statSync(file).size !== bytes.length) return
      fs.truncateSync(file, 7)
      truncations++
    }
    if (publish === '独占复制') {
      // 首次大小校验已通过，在独占复制打开源文件前截断。
      t.mock.method(fs.promises, 'link', async file => {
        truncate(file)
        throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' })
      })
    } else {
      const lstat = fs.promises.lstat
      t.mock.method(fs.promises, 'lstat', async(...args) => {
        truncate(args[0])
        return lstat(...args)
      })
    }
    const run = start(item, dir, !overwrite)
    const result = await run.done
    assert.equal(result.action, 'error')
    assert.equal(result.data.message, 'Incomplete download')
    assert.equal(truncations, 3)
    assert.equal(run.actions.some(event => event.action === 'complete'), false)
    assert.deepEqual(fs.readdirSync(dir), overwrite ? [fileName] : [])
    if (overwrite) assert.deepEqual(fs.readFileSync(target), original)
  })
}

test('下载途中出现的同名文件不能被提交步骤覆盖', { timeout: 5000 }, async t => {
  const { dir, task, target } = await setup(t, (req, res) => {
    fs.writeFileSync(target, original)
    reply(res, bytes)
  })
  const result = await start(task(), dir).done
  assert.equal(result.data?.error, 'download_status_error_check_path_exist')
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

test('关闭跳过同名时，断网自动重试不能覆盖首次请求后出现的文件', { timeout: 6000 }, async t => {
  let connection
  const { dir, task, target } = await setup(t, (req, res) => {
    if (connection) return reply(res, bytes)
    connection = res
    sendPartial(res)
  })
  const run = start(task(), dir, false)
  await run.progress
  fs.writeFileSync(target, original)
  connection.destroy()
  const result = await run.done
  assert.equal(result.data?.error, 'download_status_error_check_path_exist')
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

for (const replace of [true, false]) {
  test(`允许覆盖时自动重试只替换首次检查过的成品，期间换过文件=${replace}`, { timeout: 5000 }, async t => {
    let requests = 0
    const { dir, task, target } = await setup(t, (req, res) => {
      if (++requests > 1) return reply(res, bytes)
      if (replace) {
        fs.writeFileSync(target + '.new', other)
        fs.renameSync(target + '.new', target)
      }
      res.writeHead(503).end()
    })
    fs.writeFileSync(target, original)
    const result = await start(task(), dir, false).done
    assert.equal(result.action, replace ? 'error' : 'complete')
    assert.deepEqual(fs.readFileSync(target), replace ? other : bytes)
    assert.deepEqual(fs.readdirSync(dir), [fileName])
  })
}

for (const restart of [false, true]) {
  test(`刷新地址后总长由 100 变成 120，即使重叠的 10 字节相同也从头下载，重载任务=${restart}`, { timeout: 5000 }, async t => {
    const ranges = []
    const updated = Buffer.from(other.subarray(0, 120))
    bytes.copy(updated, 50, 50, 60)
    let connection
    const { dir, task, target } = await setup(t, (req, res) => {
      ranges.push(req.headers.range)
      if (!connection) {
        connection = res
        res.writeHead(200, { 'content-length': 100 })
        return res.write(bytes.subarray(0, 60))
      }
      if (req.url === '/a') return res.writeHead(403).end()
      reply(res, updated, Number(req.headers.range.match(/bytes=(\d+)/)[1]))
    })
    const item = task()
    let run = start(item, dir)
    assert.equal((await run.progress).downloaded, 60)
    if (restart) {
      await worker.pauseTask(item.id)
      run = start(structuredClone(item), dir)
    } else connection.destroy()
    await run.refresh
    worker.updateUrl(item.id, new URL('/new', item.metadata.url).href)
    assert.equal((await run.done).action, 'complete')
    assert.deepEqual(ranges, ['bytes=0-', 'bytes=50-', 'bytes=50-', 'bytes=0-'])
    assert.deepEqual(fs.readFileSync(target), updated)
  })
}

test('续传收到带部分 Content-Range 的 200 时拒绝截断和提交，保留已有成品', { timeout: 5000 }, async t => {
  const ranges = []
  const { dir, task, target } = await setup(t, (req, res) => {
    ranges.push(req.headers.range)
    if (ranges.length === 1) return sendPartial(res)
    res.writeHead(200, {
      'content-range': 'bytes 2038-4095/4096',
      'content-length': 4096 - 2038,
    })
    res.end(bytes.subarray(2038))
  })
  fs.writeFileSync(target, original)
  const item = task()
  await start(item, dir, false).progress
  await worker.pauseTask(item.id)
  const result = await start(item, dir, false).done
  assert.equal(result.action, 'error')
  assert.match(result.data.message, /Invalid Content-Range/)
  assert.ok(ranges.slice(1).every(range => range === 'bytes=2038-'))
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

for (const scenario of ['200', '416', '移除']) {
  test(`暂停后换成等长普通临时文件，${scenario} 不能写入或删除替换文件`, { timeout: 5000 }, async t => {
    let requests = 0
    const { dir, task, target } = await setup(t, (req, res) => {
      if (++requests === 1) return sendPartial(res)
      if (scenario === '416' && requests === 2) return res.writeHead(416).end()
      reply(res, bytes)
    })
    const item = task()
    await start(item, dir).progress
    await worker.pauseTask(item.id)
    const restored = structuredClone(item)
    const temporary = restored.metadata.tempPath
    const replacement = other.subarray(0, 2048)
    fs.writeFileSync(temporary + '.new', replacement)
    fs.renameSync(temporary + '.new', temporary)
    if (scenario === '移除') {
      await worker.removeTask(restored.id, restored.metadata)
    } else {
      const result = await start(restored, dir).done
      assert.equal(result.data?.error, 'download_status_error_check_path_exist')
    }
    assert.deepEqual(fs.readFileSync(temporary), replacement)
    assert.equal(fs.existsSync(target), false)
    assert.equal(requests, 1)
  })
}

test('历史任务缺失文件身份时保留旧临时文件，在原目录从头下载', { timeout: 5000 }, async t => {
  const ranges = []
  const { dir, task, target } = await setup(t, (req, res) => {
    ranges.push(req.headers.range)
    if (ranges.length === 1) return sendPartial(res)
    reply(res, other)
  })
  const item = task()
  await start(item, dir).progress
  await worker.pauseTask(item.id)
  const temporary = item.metadata.tempPath
  delete item.metadata.fileIdentity
  await worker.removeTask(item.id, item.metadata)
  assert.deepEqual(fs.readFileSync(temporary), bytes.subarray(0, 2048))
  const result = await start(item, path.join(dir, '新目录'), false).done
  assert.equal(result.action, 'complete')
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=0-'])
  assert.deepEqual(fs.readFileSync(target), other)
  assert.deepEqual(fs.readFileSync(temporary), bytes.subarray(0, 2048))
})

test('移除暂停任务仅清除该任务的临时文件，不能借用其他任务的路径', { timeout: 5000 }, async t => {
  const { dir, task, target } = await setup(t, (req, res) => sendPartial(res))
  const item = task()
  const run = start(item, dir)
  await run.progress
  await worker.pauseTask(item.id)
  fs.writeFileSync(target, original)
  const temporary = item.metadata.tempPath
  await worker.removeTask('b', item.metadata)
  assert.equal(fs.statSync(temporary).size, 2048)
  await worker.removeTask(item.id, { ...item.metadata, tempPath: target })
  assert.deepEqual(fs.readFileSync(target), original)
  await worker.removeTask(item.id, item.metadata)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

for (const copy of [false, true]) {
  test(`多块下载和短写只在文件边界核对身份，独占复制=${copy}`, { timeout: 5000 }, async t => {
    let first
    const { dir, task, target } = await setup(t, (req, res) => {
      first = res
      sendPartial(res)
    })
    if (copy) t.mock.method(fs.promises, 'link', async() => { throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' }) })
    const open = fs.promises.open
    const handles = []
    t.mock.method(fs.promises, 'open', async(...args) => {
      const file = await open(...args)
      const calls = { stats: 0, writes: 0 }
      handles.push(calls)
      const stat = file.stat.bind(file)
      const write = file.write.bind(file)
      file.stat = async(...args) => {
        calls.stats++
        return stat(...args)
      }
      file.write = async(chunk, offset, length, position) => {
        calls.writes++
        return write(chunk, offset, Math.min(length, 256), position)
      }
      return file
    })
    const run = start(task(), dir)
    await run.progress
    assert.deepEqual(handles, [{ stats: 1, writes: 8 }])
    first.end(bytes.subarray(2048))
    const result = await run.done
    assert.equal(result.action, 'complete')
    assert.equal(result.fileVersion, getFileVersion(target))
    assert.deepEqual(fs.readFileSync(target), bytes)
    assert.deepEqual(handles, [
      { stats: 1, writes: 16 },
      ...(copy ? [{ stats: 2, writes: 0 }, { stats: 2, writes: 16 }] : []),
    ])
  })
}

test('暂停时最后一块尚未上报进度，仍能按实际字节数续传', { timeout: 5000 }, async t => {
  const ranges = []
  let first
  const { dir, task, target } = await setup(t, (req, res) => {
    ranges.push(req.headers.range)
    if (first) return reply(res, bytes, Number(req.headers.range.match(/bytes=(\d+)/)[1]))
    first = res
    sendPartial(res)
  })
  const written = Promise.withResolvers()
  const open = fs.promises.open
  t.mock.method(fs.promises, 'open', async(...args) => {
    const file = await open(...args)
    const write = file.write.bind(file)
    file.write = async(...args) => {
      const result = await write(...args)
      if (args[3] === 2048) written.resolve()
      return result
    }
    return file
  }, { times: 1 })
  const item = task()
  const run = start(item, dir)
  await run.progress
  first.write(bytes.subarray(2048, 3072))
  await written.promise
  const paused = await worker.pauseTask(item.id)
  assert.equal(paused.downloaded, 3072)
  assert.equal(run.actions.filter(event => event.action === 'progress').length, 1)
  item.metadata.fileIdentity = paused.fileIdentity
  assert.equal((await start(structuredClone(item), dir).done).action, 'complete')
  assert.deepEqual(ranges, ['bytes=0-', 'bytes=3062-'])
  assert.deepEqual(fs.readFileSync(target), bytes)
})

test('收到部分数据后断开再遇 416，不破坏待替换的成品或遗留临时文件', { timeout: 6000 }, async t => {
  let connection
  const { dir, task, target } = await setup(t, (req, res) => {
    if (connection) return res.writeHead(416).end()
    connection = res
    sendPartial(res)
  })
  fs.writeFileSync(target, original)
  const run = start(task(), dir, false)
  await run.progress
  assert.deepEqual(fs.readFileSync(target), original)
  connection.destroy()
  assert.equal((await run.done).action, 'error')
  assert.deepEqual(fs.readFileSync(target), original)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
})

test('被硬链接替换的临时文件不能作为续传或删除目标', { timeout: 5000 }, async t => {
  const { dir, task, target } = await setup(t, (req, res) => sendPartial(res))
  const item = task()
  await start(item, dir).progress
  await worker.pauseTask(item.id)
  fs.writeFileSync(target, original)
  const temporary = item.metadata.tempPath
  fs.unlinkSync(temporary)
  fs.linkSync(target, temporary)
  const result = await start(item, dir, false).done
  assert.equal(result.data?.error, 'download_status_error_check_path_exist')
  assert.deepEqual(fs.readFileSync(target), original)
  assert.equal(fs.statSync(target).nlink, 2)
})

for (const publish of ['硬链接', '独占复制']) {
  for (const replace of [false, true]) {
    test(`${publish}提交后首次清理失败仍完成，释放任务时重新核验临时文件，已替换=${replace}`, { timeout: 5000 }, async t => {
      let requests = 0
      const { dir, task, target } = await setup(t, (req, res) => {
        requests++
        reply(res, bytes)
      })
      const item = task()
      const busy = () => Object.assign(new Error('临时文件被占用'), { code: 'EPERM' })
      if (publish === '独占复制') t.mock.method(fs.promises, 'link', async() => { throw busy() })
      const unlink = fs.promises.unlink
      let attempts = 0
      t.mock.method(fs.promises, 'unlink', async file => {
        assert.equal(file, item.metadata.tempPath)
        if (++attempts === 1) throw busy()
        await unlink(file)
      })
      const result = await start(item, dir).done
      assert.equal(result.action, 'complete')
      assert.equal(requests, 1)
      const temporary = item.metadata.tempPath
      assert.equal(fs.existsSync(temporary), true)
      if (replace) {
        fs.writeFileSync(temporary + '.new', original)
        fs.renameSync(temporary + '.new', temporary)
      }
      await worker.removeTask(item.id)
      assert.deepEqual(fs.readFileSync(target), bytes)
      assert.equal(attempts, replace ? 1 : 2)
      if (replace) assert.deepEqual(fs.readFileSync(temporary), original)
      else assert.deepEqual(fs.readdirSync(dir), [fileName])
    })
  }
}

for (const change of ['未变', '同名替换', '原地改写']) {
  test(`独占复制中途失败，仅清除本次写入的残片，${change}`, { timeout: 5000 }, async t => {
    const { dir, task, target } = await setup(t, (req, res) => reply(res, bytes))
    t.mock.method(fs.promises, 'link', async() => { throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' }) })
    const replacement = other.subarray(0, 512)
    const open = fs.promises.open
    t.mock.method(fs.promises, 'open', async(...args) => {
      const file = await open(...args)
      if (args[1] === 'r') {
        file.createReadStream = async function * interruptedCopy() {
          yield bytes.subarray(0, 512)
          if (change === '同名替换') {
            fs.writeFileSync(target + '.other', replacement)
            fs.renameSync(target + '.other', target)
          } else if (change === '原地改写') fs.writeFileSync(target, replacement)
          throw Object.assign(new Error('后续读取被拒绝'), { code: 'EACCES' })
        }
      }
      return file
    })
    const result = await start(task(), dir).done
    assert.equal(result.data?.error, 'download_status_error_write')
    assert.deepEqual(fs.readdirSync(dir), change === '未变' ? [] : [fileName])
    if (change !== '未变') assert.deepEqual(fs.readFileSync(target), replacement)
  })
}

for (const publish of ['硬链接', '重命名', '独占复制']) {
  for (const scenario of ['正常', '替换', '替换并暂停']) {
    test(`${publish}提交后${scenario}，只返回本次成品的标签版本`, { timeout: 5000 }, async t => {
      let requests = 0
      const { dir, task, target } = await setup(t, (req, res) => {
        requests++
        reply(res, bytes)
      })
      const item = task()
      if (publish === '重命名') fs.writeFileSync(target, original)
      if (publish === '独占复制') {
        t.mock.method(fs.promises, 'link', async() => { throw Object.assign(new Error('不支持硬链接'), { code: 'ENOTSUP' }) })
      }
      const operation = { 硬链接: 'link', 重命名: 'rename', 独占复制: 'unlink' }[publish]
      const commit = fs.promises[operation]
      const published = Promise.withResolvers()
      const finish = Promise.withResolvers()
      t.mock.method(fs.promises, operation, async(...args) => {
        await commit(...args)
        published.resolve()
        await finish.promise
      }, { times: 1 })
      const run = start(item, dir, publish !== '重命名')
      await published.promise
      if (scenario !== '正常') {
        fs.writeFileSync(target + '.other', other)
        fs.renameSync(target + '.other', target)
      }
      const paused = scenario === '替换并暂停' && worker.pauseTask(item.id)
      finish.resolve()
      const result = await (paused || run.done)
      if (paused) {
        assert.equal(result.completed, true)
        assert.equal(run.actions.some(event => event.action === 'complete'), false)
      } else assert.equal(result.action, 'complete')
      assert.equal(requests, 1)
      assert.deepEqual(fs.readFileSync(target), scenario === '正常' ? bytes : other)
      if (scenario === '正常') assert.equal(result.fileVersion, getFileVersion(target))
      else assert.notEqual(result.fileVersion, getFileVersion(target))
    })
  }
}

for (const change of ['未变', '清理后替换', '重试前原地改写', '重试前仅改变 ctime']) {
  test(`硬链接清理重试时暂停，只为已核验的成品更新标签版本，${change}`, { timeout: 5000 }, async t => {
    const { dir, task, target } = await setup(t, (req, res) => reply(res, bytes))
    const item = task()
    const unlink = fs.promises.unlink
    let attempts = 0
    t.mock.method(fs.promises, 'unlink', async file => {
      if (++attempts === 1) throw Object.assign(new Error('临时文件被占用'), { code: 'EPERM' })
      await unlink(file)
      if (change === '清理后替换') {
        fs.writeFileSync(target + '.other', other)
        fs.renameSync(target + '.other', target)
      }
    })
    const result = await start(item, dir).done
    assert.equal(result.action, 'complete')
    if (change === '重试前原地改写') fs.writeFileSync(target, other)
    if (change === '重试前仅改变 ctime') {
      fs.linkSync(target, target + '.link')
      fs.unlinkSync(target + '.link')
    }
    const paused = await worker.pauseTask(item.id)
    assert.equal(paused.completed, true)
    assert.equal(attempts, change.startsWith('重试前') ? 1 : 2)
    assert.deepEqual(fs.readFileSync(target), change === '未变' || change === '重试前仅改变 ctime' ? bytes : other)
    if (change === '未变') assert.equal(paused.fileVersion, getFileVersion(target))
    else assert.notEqual(paused.fileVersion, getFileVersion(target))
  })
}

test('暂停与最后一步文件提交重叠时，按实际结果返回完成状态', { timeout: 5000 }, async t => {
  const { dir, task, target } = await setup(t, (req, res) => reply(res, bytes))
  const publishing = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const link = fs.promises.link
  t.mock.method(fs.promises, 'link', async(from, to) => {
    await link(from, to)
    publishing.resolve()
    await finish.promise
  })
  const item = task()
  const run = start(item, dir)
  await publishing.promise
  const paused = worker.pauseTask(item.id)
  finish.resolve()
  const { fileVersion, ...progress } = await paused
  assert.equal(typeof fileVersion, 'string')
  assert.deepEqual(progress, { completed: true, downloaded: 4096, total: 4096 })
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
  assert.equal(run.actions.some(action => action.action === 'complete'), false)
})

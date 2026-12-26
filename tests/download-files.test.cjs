const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { once } = require('node:events')
const worker = require('@renderer/worker/download/download')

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
    dir, target: path.join(dir, fileName),
    task(id = 'a') {
      const task = {
        id, isComplate: false, downloaded: 0, total: 0, progress: 0, status: 'pause',
        metadata: { fileName, filePath: path.join(dir, fileName), url: `http://127.0.0.1:${server.address().port}/${id}` },
      }
      tasks.push(task)
      return task
    },
  }
}

const start = (task, dir, skip = true) => {
  const progress = Promise.withResolvers()
  const done = Promise.withResolvers()
  const actions = []
  const ready = worker.startTask(task, dir, skip, action => {
    actions.push(action)
    if (action.action === 'progress') progress.resolve(action.data)
    if (action.action === 'complete' || action.action === 'error') done.resolve(action)
  })
  return { ready, actions, done: done.promise, progress: progress.promise }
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
  assert.deepEqual(await paused, { completed: true, downloaded: 4096, total: 4096 })
  assert.deepEqual(fs.readFileSync(target), bytes)
  assert.deepEqual(fs.readdirSync(dir), [fileName])
  assert.equal(run.actions.some(action => action.action === 'complete'), false)
})

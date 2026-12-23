// Verify the signed application copied from a DMG on its native architecture.
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { version } = require('../package.json')

const run = (command, args) => execFileSync(command, args, { encoding: 'utf8' }).trim()

async function getPort() {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  server.close()
  await once(server, 'close')
  return port
}

async function hasMainWindow(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  const pages = await response.json()
  const page = pages.find(page => page.type === 'page' && page.url.includes('/index.html'))
  if (!page?.webSocketDebuggerUrl) return false

  const socket = new WebSocket(page.webSocketDebuggerUrl)
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
      setTimeout(() => reject(new Error('DevTools connection timed out')), 2000).unref()
    })
    return await new Promise((resolve, reject) => {
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data)
        if (message.id === 1) resolve(message.result?.result?.value === true)
      })
      socket.addEventListener('error', reject, { once: true })
      setTimeout(() => reject(new Error('DevTools response timed out')), 2000).unref()
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: 'Boolean(document.querySelector("#toolbar input") && document.querySelector("#player") && window.lxData)',
          returnByValue: true,
        },
      }))
    })
  } finally {
    socket.close()
  }
}

async function verifyLaunch(executable, profile) {
  const port = await getPort()
  const child = spawn(executable, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--mute-audio',
  ], { stdio: 'inherit' })
  let spawnError
  child.on('error', error => { spawnError = error })
  const deadline = Date.now() + 30000
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError
      assert(child.exitCode === null && child.signalCode === null, `App exited: ${child.exitCode ?? child.signalCode}`)
      try {
        if (await hasMainWindow(port)) {
          console.log('Main window, search input and playback controls loaded')
          return
        }
      } catch (error) {
        if (Date.now() >= deadline) throw error
      }
      await delay(250)
    }
    throw new Error('Timed out waiting for the main window')
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill()
      await Promise.race([once(child, 'exit'), delay(5000)])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await once(child, 'exit')
      }
    }
  }
}

async function main(dmg) {
  assert.equal(process.platform, 'darwin')
  assert(dmg && process.argv.length === 3, 'Usage: node tests/mac-package.cjs <dmg>')
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lx-mac-package-'))
  const mount = path.join(directory, 'mount')
  const install = path.join(directory, 'Applications', 'lx-music-desktop.app')
  const executable = path.join(install, 'Contents/MacOS/lx-music-desktop')
  let mounted = false
  try {
    await fs.mkdir(mount)
    await fs.mkdir(path.dirname(install))
    run('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, dmg])
    mounted = true
    run('ditto', [path.join(mount, 'lx-music-desktop.app'), install])
    run('hdiutil', ['detach', mount])
    mounted = false

    run('codesign', ['--verify', '--deep', '--strict', install])
    const actualVersion = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleShortVersionString', path.join(install, 'Contents/Info.plist')])
    assert.equal(actualVersion, version)
    const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
    assert.equal(run('lipo', ['-archs', executable]), arch)
    const titlebar = path.join(install, 'Contents/Resources/app.asar.unpacked/dist/mac-titlebar.node')
    run('lipo', ['-verify_arch', arch, titlebar])
    console.log(`Verified installed ${actualVersion} ${process.arch} app signature`)
    const profile = path.join(directory, 'profile')
    await verifyLaunch(executable, profile)
    const database = await fs.stat(path.join(profile, 'LxDatas', 'lx.data.db'))
    assert(database.size > 0, 'Application database was not initialized')
  } finally {
    if (mounted) run('hdiutil', ['detach', mount])
    await fs.rm(directory, { recursive: true, force: true })
  }
}

main(process.argv[2]).catch(error => {
  console.error(error)
  process.exitCode = 1
})

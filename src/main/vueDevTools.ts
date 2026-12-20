import { app, net, session } from 'electron'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import unzip from '@tomjs/unzip-crx'
import { getMainWindowSession } from './modules/winMain/main'

const extensionId = 'nhdogjmejiglipccpnnnanhbledajbpd'

const hasDevToolsPage = async(extensionPath: string): Promise<boolean> => {
  try {
    const manifest = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8')) as { devtools_page?: unknown } | null
    return typeof manifest?.devtools_page === 'string' && existsSync(path.join(extensionPath, manifest.devtools_page))
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (err instanceof SyntaxError || code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

const prepareExtension = async(): Promise<string> => {
  const extensionsDir = path.join(app.getPath('userData'), 'extensions')
  const extensionPath = path.join(extensionsDir, extensionId)
  if (await hasDevToolsPage(extensionPath)) return extensionPath

  await mkdir(extensionsDir, { recursive: true })
  const tempDir = await mkdtemp(path.join(extensionsDir, 'vue-devtools-'))
  try {
    const url = new URL('https://clients2.google.com/service/update2/crx')
    url.search = new URLSearchParams({
      response: 'redirect',
      acceptformat: 'crx2,crx3',
      x: `id=${extensionId}&uc`,
      prodversion: process.versions.chrome,
    }).toString()
    const response = await net.fetch(url.toString(), { signal: AbortSignal.timeout(30_000) })
    if (response.status !== 200) throw new Error(`Vue DevTools download failed (HTTP ${response.status})`)
    const archive = Buffer.from(await response.arrayBuffer())
    if (archive.subarray(0, 4).toString() !== 'Cr24') throw new Error('Vue DevTools download did not return a CRX file')

    const archivePath = path.join(tempDir, 'vue-devtools.crx')
    const unpackedPath = path.join(tempDir, 'unpacked')
    await writeFile(archivePath, archive)
    await unzip(archivePath, unpackedPath)
    if (!await hasDevToolsPage(unpackedPath)) throw new Error('Vue DevTools archive is missing its manifest or DevTools page')

    await rename(archivePath, `${extensionPath}.crx`)
    await rm(extensionPath, { recursive: true, force: true })
    await rename(unpackedPath, extensionPath)
    return extensionPath
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

const install = async() => {
  await app.whenReady()
  const extensionPath = await prepareExtension()
  const targets = [
    ['main window', getMainWindowSession()],
    ['lyric window', session.defaultSession],
  ] as const
  await Promise.all(targets.map(async([name, targetSession]) => {
    try {
      const installed = targetSession.extensions.getAllExtensions().find(extension => extension.path === extensionPath)
      const extension = installed ?? await targetSession.extensions.loadExtension(extensionPath)
      console.log(`[${name}] Added Extension: ${extension.name}`)
    } catch (err) {
      console.error(`[${name}] Vue DevTools installation failed:`, err)
    }
  }))
}

let installPromise: Promise<void> | undefined
export const installVueDevTools = async(): Promise<void> => {
  installPromise ??= install().finally(() => { installPromise = undefined })
  await installPromise
}

import { setMeta } from '@common/utils/musicMeta'
import getFileVersion from '@common/utils/musicMeta/fileVersion'
import { buildLyrics } from './lrcTool'

export const writeMeta = ({ filePath, fileVersion, isEmbedLyricLx, isEmbedLyricT, isEmbedLyricR, ...meta }: {
  filePath: string
  fileVersion: string
  isEmbedLyricLx: boolean
  isEmbedLyricT: boolean
  isEmbedLyricR: boolean
  title: string
  artist: string
  album: string
  APIC: string | null
}, lyric: LX.Music.LyricInfo, proxy?: { host: string, port: number }) => {
  if (getFileVersion(filePath) !== fileVersion) return
  return setMeta(filePath, { ...meta, fileVersion, lyrics: buildLyrics(lyric, isEmbedLyricLx, isEmbedLyricT, isEmbedLyricR) }, proxy)
}

export { saveLrc } from './utils'

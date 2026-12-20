import { toNewMusicInfo } from '@common/utils/tools'
import { markRaw } from '@common/utils/vueTools'
import { heartId } from '@common/utils/heartId'
import type { RawTrack } from '@common/types/heartMode'
import { hasDislike } from '@renderer/core/dislikeList'
import musicDetail from './musicDetail'

export type Music = LX.Music.MusicInfo | LX.Download.ListItem
export const unwrapMusicInfo = (music: Music) => 'progress' in music ? music.metadata.musicInfo : music
export const seedId = (music?: Music | null) => {
  const song = music && unwrapMusicInfo(music)
  return song?.source === 'wy' ? heartId(song.meta.songId) : null
}

export const convertTracks = (items: RawTrack[], seen: ReadonlySet<string> = new Set()) => {
  const ids = new Set<string>()
  const tracks = []
  for (const item of items) {
    const id = heartId(item.id)
    const { songInfo, recommended, alg } = item
    if (!id || ids.has(id) || seen.has(id) || heartId(songInfo?.id) !== id || heartId(songInfo.privilege?.id) !== id) continue
    const [raw] = musicDetail.filterList({ songs: [songInfo], privileges: [songInfo.privilege] })
    if (!raw?.name || typeof raw.name !== 'string' || typeof raw.singer !== 'string') continue
    ids.add(id)
    const musicInfo = toNewMusicInfo(raw)
    if (musicInfo.source !== 'wy') continue
    tracks.push({ musicInfo: markRaw(musicInfo), recommended: recommended === true, alg })
  }
  return tracks
}

export const normalize = (items: RawTrack[], seen?: ReadonlySet<string>) =>
  convertTracks(items, seen).filter(track => !hasDislike(track.musicInfo))

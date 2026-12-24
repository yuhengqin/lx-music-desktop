import { getDB } from '../db'
import { prepareStatement } from '../statementCache'

const limit = 300

export const recordRecentPlay = ({ musicInfo, playedAt, downloadId }: LX.Player.PlaybackStart) => {
  if (!musicInfo?.id || typeof musicInfo.id !== 'string' || !musicInfo.meta ||
    typeof musicInfo.name !== 'string' || typeof musicInfo.singer !== 'string' ||
    (downloadId !== undefined && typeof downloadId !== 'string') || !Number.isSafeInteger(playedAt) || playedAt <= 0) {
    throw new Error('Invalid recent play')
  }
  const db = getDB()
  db.transaction(() => {
    // 重播分配新序号。同毫秒内的切歌也按实际写入顺序排列，旧选区不能删掉新记录。
    prepareStatement(db, 'INSERT OR REPLACE INTO recent_play (musicId, playedAt, musicInfo, downloadId) VALUES (?, ?, ?, ?)')
      .run(musicInfo.id, playedAt, JSON.stringify(musicInfo), downloadId ?? null)
    prepareStatement(db, 'DELETE FROM recent_play WHERE sequence IN (SELECT sequence FROM recent_play ORDER BY sequence DESC LIMIT -1 OFFSET ?)').run(limit)
  })()
}

export const getRecentPlays = (): LX.Player.RecentPlay[] => {
  const rows = prepareStatement<[], { sequence: number, playedAt: number, musicInfo: string, downloadId: string | null }>(
    getDB(),
    'SELECT sequence, playedAt, musicInfo, downloadId FROM recent_play ORDER BY sequence DESC',
  ).all()
  return rows.map(({ sequence, playedAt, musicInfo, downloadId }) => ({
    sequence, playedAt, musicInfo: JSON.parse(musicInfo) as LX.Music.MusicInfo, downloadId: downloadId ?? undefined,
  }))
}

export const removeRecentPlays = (sequences: number[]) => {
  if (!Array.isArray(sequences) || sequences.length > limit || !sequences.every(Number.isSafeInteger)) throw new Error('Invalid recent play selection')
  const db = getDB()
  const remove = prepareStatement(db, 'DELETE FROM recent_play WHERE sequence = ?')
  db.transaction(() => {
    for (const sequence of sequences) remove.run(sequence)
  })()
}

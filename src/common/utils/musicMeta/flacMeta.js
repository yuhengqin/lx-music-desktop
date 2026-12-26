const writeTags = require('./writeTags')

module.exports = (filePath, meta, proxy) => {
  const { title, artist, album, lyrics } = meta
  const patch = { title, artist, album }
  if (lyrics) patch.lyrics = lyrics
  return writeTags(filePath, patch, meta, proxy)
}

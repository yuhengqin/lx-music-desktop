const writeTags = require('./writeTags')

module.exports = (filePath, { title, artist, album, lyrics, APIC }, proxy) => {
  const patch = { title, artist, album }
  if (lyrics) patch.lyrics = lyrics
  return writeTags(filePath, patch, APIC, proxy)
}

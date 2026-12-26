const writeTags = require('./writeTags')

module.exports = (filePath, { title, artist, album, lyrics, APIC }, proxy) => {
  const patch = { title, artist, album }
  if (lyrics) patch.lyrics = [{ language: 'zho', text: lyrics }]
  return writeTags(filePath, patch, APIC, proxy, { replaceId3: true })
}

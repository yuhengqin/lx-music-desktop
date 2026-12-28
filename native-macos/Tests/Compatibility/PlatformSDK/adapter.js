// 原 decodeQrc 调用解压桥前保留整块字节，连同尾部对齐字节一起校验。
let packed
function inflate(bytes, options, done) {
  packed = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
  nativeInflate(bytes, options, done)
}

async function evaluate(item) {
  switch (item.kind) {
    case 'sign':
      return zzcSign(item.text)
    case 'search': {
      const req = item.body['music.search.SearchCgiService'] ?? item.body.req
      if (item.body.code != 0 || req?.code != 0) throw Error('搜索失败')
      const { body, meta } = req.data
      const { items, total } = readSearchPage(body?.song?.list, meta?.sum, 1, 50)
      return { total, list: search.handleResult(items) }
    }
    case 'playlist': {
      if (item.body.code !== 0 || item.body.subcode !== 0) throw Error('歌单请求失败')
      const { songlist, songnum, total_song_num } = item.body.cdlist[0]
      return {
        snapshotComplete: isCompleteSnapshot(songlist, songnum, total_song_num),
        list: playlist.filterListDetail(songlist),
      }
    }
    case 'qrc': {
      packed = null
      const xml = await decodeQrc(item.hex)
      if (!packed || !xml) throw Error('无效的合成 QRC')
      return { packed, xml, ...parseTools.parse(xml) }
    }
    default: throw Error('未知任务')
  }
}

return async function run(input) {
  const out = []
  for (const item of JSON.parse(input)) out.push(await evaluate(item))
  return JSON.stringify(out)
}

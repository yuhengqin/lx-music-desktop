// 纯函数沿用旧版 kg 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let kg = #"""
const onlineSource = 'kg'
if (op === 'boards') {
  return result([
    ["8888","TOP500"],
    ["6666","飙升榜"],
    ["59703","蜂鸟流行音乐榜"],
    ["52144","抖音热歌榜"],
    ["52767","快手热歌榜"],
    ["24971","DJ热歌榜"],
    ["23784","网络红歌榜"],
    ["44412","说唱先锋榜"],
    ["31308","内地榜"],
    ["33160","电音榜"],
    ["31313","香港地区榜"],
    ["51341","民谣榜"],
    ["54848","台湾地区榜"],
    ["31310","欧美榜"],
    ["33162","ACG新歌榜"],
    ["31311","韩国榜"],
    ["31312","日本榜"],
    ["49225","80后热歌榜"],
    ["49223","90后热歌榜"],
    ["49224","00后热歌榜"],
    ["33165","粤语金曲榜"],
    ["33166","欧美金曲榜"],
    ["33163","影视金曲榜"],
    ["51340","伤感榜"],
    ["35811","会员专享榜"],
    ["37361","雷达榜"],
    ["21101","分享榜"],
    ["46910","综艺新歌榜"],
    ["30972","酷狗音乐人原创榜"],
    ["60170","闽南语榜"],
    ["65234","儿歌榜"],
    ["4681","美国BillBoard榜"],
    ["25028","Beatport电子舞曲榜"],
    ["4680","英国单曲榜"],
    ["38623","韩国Melon音乐榜"],
    ["42807","joox本地热歌榜"],
    ["36107","小语种热歌榜"],
    ["4673","日本公信榜"],
    ["46868","日本SPACE SHOWER榜"],
    ["42808","KKBOX风云榜"],
    ["60171","越南语榜"],
    ["60172","泰语榜"],
    ["59895","R&B榜"],
    ["59896","摇滚榜"],
    ["59897","爵士榜"],
    ["59898","乡村音乐榜"],
    ["59900","纯音乐榜"],
    ["59899","古典榜"],
    ["22603","5sing音乐榜"],
    ["21335","繁星音乐榜"],
    ["33161","古风新歌榜"]
  ].map(([bangid, name]) => ({id: onlineSource + '__' + bangid, bangid, name, source: onlineSource})))
}
const webKey = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt'
if (op === 'signatureParams') {
  const key = p.platform === 'web' ? webKey : 'OIlwieks28dk2k092lksi2UIkp'
  return result(md5(key + p.params.split('&').sort().join('') + p.body + key))
}
// 只保留 infSign 的 H5 签名分支，不引入厂商脚本的客户端调用、页面和导航对象。
if (op === 'infSign') {
  const params = { srcappid: '2919', clientver: '20000' }
  if (!p.isCDN) Object.assign(params, {clienttime: p.time, mid: p.time, uuid: p.time, dfid: '-'})
  const values = { ...params, ...p.params }
  const fields = Object.keys(values).sort().map(key => key + '=' + values[key])
  if (p.body) fields.push(typeof p.body === 'object' ? result(p.body) : p.body)
  return result(md5(webKey + fields.join('') + webKey))
}
if (op === 'tracks' || op === 'info' || op === 'listTracks') {
  return result(p.map(item => {
    const raw = item.audio_info
    const sizes = raw ? [raw.filesize, raw.filesize_320, raw.filesize_flac, raw.filesize_high]
      : [item.FileSize, item.HQFileSize, item.SQFileSize, item.ResFileSize]
    const hashes = raw ? [raw.hash, raw.hash_320, raw.hash_flac, raw.hash_high]
      : [item.FileHash, item.HQFileHash, item.SQFileHash, item.ResFileHash]
    const types = ['128k', '320k', 'flac', 'flac24bit'].flatMap((type, i) =>
      Number(sizes[i]) > 0 ? [{type, size: sizeFormate(+sizes[i]), hash: hashes[i]}] : [])
    if (raw) return {
      singer: decodeName(item.author_name), name: decodeName(item.songname), types, hash: raw.hash,
      albumName: decodeName(item.album_info?.album_name), interval: formatPlayTime(parseInt(raw.timelength) / 1000)
    }
    return {
      singer: decodeName(formatSingerName(item.Singers)), name: decodeName((item.OriSongName ?? '') + (item.Suffix ? ' ' + item.Suffix : '')),
      albumName: decodeName(item.AlbumName), hash: item.FileHash, interval: formatPlayTime(item.Duration), types,
      versionHints: [item.SongName, item.Subtitle, item.Auxiliary, item.OriOtherName, item.OtherName],
      recordingBytes: { hq: sizes[1], lossless: sizes.slice(2) }
    }
  }))
}
const headExp = /^.*\[id:\$\w+\]\n/

const parseLyric = str => {
  str = str.replace(/\r/g, '')
  if (headExp.test(str)) str = str.replace(headExp, '')
  let trans = str.match(/\[language:([\w=\\/+]+)\]/)
  let lyric
  let rlyric
  let tlyric
  if (trans) {
    str = str.replace(/\[language:[\w=\\/+]+\]\n/, '')
    let json = JSON.parse(text(unbase64(trans[1])))
    for (const item of json.content) {
      switch (item.type) {
        case 0:
          rlyric = item.lyricContent
          break
        case 1:
          tlyric = item.lyricContent
          break
      }
    }
  }
  let i = 0
  let lxlyric = str.replace(/\[((\d+),\d+)\].*/g, str => {
    let result = str.match(/\[((\d+),\d+)\].*/)
    let time = parseInt(result[2])
    let ms = (time % 1000).toString().padStart(3, '0')
    time /= 1000
    let m = parseInt(time / 60).toString().padStart(2, '0')
    time %= 60
    let s = parseInt(time).toString().padStart(2, '0')
    time = `${m}:${s}.${ms}`
    if (rlyric) rlyric[i] = `[${time}]${rlyric[i]?.join('') ?? ''}`
    if (tlyric) tlyric[i] = `[${time}]${tlyric[i]?.join('') ?? ''}`
    i++
    return str.replace(result[1], time)
  })
  rlyric = rlyric ? rlyric.join('\n') : ''
  tlyric = tlyric ? tlyric.join('\n') : ''
  lxlyric = lxlyric.replace(/<(\d+,\d+),\d+>/g, '<$1>')
  lxlyric = decodeLyricName(lxlyric)
  lyric = lxlyric.replace(/<\d+,\d+>/g, '')
  rlyric = decodeLyricName(rlyric)
  tlyric = decodeLyricName(tlyric)
  return {
    lyric,
    tlyric,
    rlyric,
    lxlyric,
  }
}
if (op === 'decodeKrc') {
  const raw = unbase64(p)
  if (!raw.startsWith('6b726331')) throw Error('无效的 KRC 头')
  const key = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69]
  return lyricResult(parseLyric(inflate(xor(raw.slice(8), key))))
}
if (op === 'boardTracks') {
  return result(p.map(i => {
    const sizes = [i.filesize, i['320filesize'], i.sqfilesize, i.filesize_high]
    const hashes = [i.hash, i['320hash'], i.sqhash, i.hash_high]
    const types = ['128k','320k','flac','flac24bit'].flatMap((type,n) =>
      sizes[n] > 0 ? [{type, size: sizeFormate(sizes[n]), hash: hashes[n]}] : [])
    return {singer: formatSingerName(i.authors, 'author_name'), name: decodeName(i.songname),
      albumName: decodeName(i.remark), interval: formatPlayTime(i.duration), hash: i.hash, types}
  }))
}
if (op === 'tags') {
  return result({tags: Object.values(p.tagids).flatMap(g => g.data.map(i => onlineTag(i.id, i.name, i.parent_id, i.pname))),
    hotTag: p.hotTag.status == 1 ? Object.values(p.hotTag.data).map(i => onlineTag(i.special_id, i.special_name)) : []})
}
if (op === 'summaries') return result(p.map(i => onlineSummary('id_' + onlineId(i.specialid), i.specialname,
  i.img || i.imgurl, i.nickname, i.intro, i.play_count ?? i.total_play_count, i.songcount,
  onlineDate(i.publish_time || i.publishtime), i.total_play_count)))
if (['specialHTML', 'shareHTML', 'pcHTML', 'shareId'].includes(op)) {
  // 只读静态字面量，不执行页面脚本。字符串整体分词，URL 中的 // 和字符串里的赋值不参与匹配。
  const marker = {specialHTML:/\bglobal\b/, shareHTML:/\bphpParam\b/, pcHTML:/\bdataFromSmarty\b/,
    shareId:/global_collection_id|global_specialid|encode_gic|encode_src_gid/}[op]
  const scripts = [...p.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(m => m[1]).filter(s => s != null)
  const source = scripts.length ? scripts.filter(s => marker.test(s)).join('\n;\n') : p.replace(/<!--[\s\S]*?-->/g, '')
  const tokens = source.match(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\w$]+|===?|=>|\S/g) || []
  const t = tokens.filter(s => !s.startsWith('//') && !s.startsWith('/*'))
  const invalid = () => { throw Error('无效或不唯一的酷狗歌单数据') }
  const ends = new Map(), stack = []
  const opening = { '}':'{', ']':'[', ')':'(' }
  for (let i = 0; i < t.length; i++) {
    if (['{','[','('].includes(t[i])) stack.push(i)
    if (Object.hasOwn(opening, t[i])) {
      const start = stack.pop()
      if (t[start] !== opening[t[i]]) invalid()
      ends.set(start, i)
    }
  }
  if (stack.length) invalid()
  function scalar(s) {
    if (!s) invalid()
    if (s.startsWith('"')) return JSON.parse(s)
    if (s.startsWith("'")) return s.slice(1, -1).replace(/\\(['\\])/g, '$1')
    return s
  }
  function propertyName(token) {
    // 双引号用 JSON 解码。其余写法中的转义不能按原字面文本当作无关字段。
    if (!token.startsWith('"') && token.includes('\\')) invalid()
    return scalar(token)
  }
  function staticKey(pos) {
    if (ends.get(pos) !== pos+2 || !/^['"]/.test(t[pos+1])) invalid()
    return propertyName(t[pos+1])
  }
  // 只看当前对象的直接属性，跳过歌曲、其他歌单等嵌套对象。
  function fields(start, strict = false) {
    const entries = []
    for (let i = start + 1; i < ends.get(start); i++) {
      if (i === start+1 || t[i-1] === ',') {
        const computed = t[i] === '['
        const colon = (computed ? ends.get(i) : i) + 1
        if (t[colon] === ':') {
          entries.push([computed ? staticKey(i) : propertyName(t[i]), colon+1])
        } else if (strict) invalid()
      }
      if (ends.has(i)) i = ends.get(i)
    }
    return entries
  }
  function metadata(entries) {
    const data = {}
    for (const [key, pos] of entries) {
      const isCount = /^(?:song_?(?:count|num)|total(?:_?song_?(?:count|num)|_?count)?|count)$/i.test(key)
      if (!isCount && !['name','pic','page','specialid','listid','global_collection_id','global_specialid','encode_gic','encode_src_gid',
                       'status','error_code','errcode','err_code'].includes(key)) continue
      if (key === 'name' || key === 'pic') { data[key] = scalar(t[pos]); continue }
      if (t[pos+1] && ![',','}',';'].includes(t[pos+1])) invalid()
      const value = scalar(t[pos])
      const field = isCount ? 'songcount' : (key.startsWith('encode_') ? 'gcid' : key)
      const parsed = isCount ? onlineNumber(value) : value
      if (parsed == null || (data[field] != null && data[field] !== parsed)) invalid()
      data[field] = parsed
    }
    return data
  }
  if (op === 'shareId') {
    const targets = []
    for (const start of ends.keys()) {
      if (t[start] !== '{') continue
      const entries = fields(start)
      if (entries.some(([key]) => ['global_collection_id','global_specialid','encode_gic','encode_src_gid'].includes(key))) {
        targets.push(metadata(fields(start, true)))
      }
    }
    if (targets.length !== 1) invalid()
    return result(targets[0])
  }
  // 只展开包住整个静态成员路径的括号。动态下标、列表变更和引用转交无法证明快照完整。
  const roots = new Set(['window','globalThis','self','this'])
  function specialAssignment(i) {
    if (t[i+1] === ':' || (t[i] !== 'global' && !roots.has(t[i]))) return
    let left = i, next = i+1
    function ungroup() {
      while (t[left-1] === '(' && ends.get(left-1) === next) { left--; next++ }
    }
    function member() {
      ungroup()
      if (t[next] === '.') {
        next += 2
        if (t[next] === '\\' || t[next-1] === '\\') invalid()
        return t[next-1]
      }
      if (t[next] === '[') {
        const key = staticKey(next)
        next += 3
        return key
      }
    }
    let root = t[i]
    while (roots.has(root)) {
      root = member()
      if (root === 'this') return
    }
    if (root !== 'global') return
    const field = member()
    ungroup()
    if (t[left-1] === 'delete' || (['+', '-'].includes(t[left-1]) && t[left-2] === t[left-1])) invalid()
    if (t[next] !== '=') {
      if ((field == null || field === 'data') && ['(', '=', ','].includes(t[left-1])) invalid()
      if (field === 'data' && ['.', '[', '('].includes(t[next])) invalid()
      if (['+', '-', '*', '/', '%', '|', '&', '?', '^', '<', '>'].includes(t[next]) &&
          (t[next+1] === '=' || t[next+1] === t[next])) invalid()
      return
    }
    return [field == null ? 'global' : 'global.' + field, next+1]
  }
  const assignments = new Map()
  for (let i = 0; i < t.length; i++) {
    if (t[i-1] === '.') continue
    const entry = op === 'specialHTML' ? specialAssignment(i)
      : t[i] === (op === 'shareHTML' ? 'phpParam' : 'dataFromSmarty') && t[i+1] === '=' ? [t[i], i+2] : null
    if (!entry) continue
    const [key, pos] = entry
    if (assignments.has(key)) invalid()
    assignments.set(key, pos)
  }
  function literal(key, opening) {
    const start = assignments.get(key)
    if (start == null) throw Error('缺少字段 ' + key)
    const end = ends.get(start)
    if (t[start] !== opening || end == null || (t[end+1] && t[end+1] !== ';')) invalid()
    return t.slice(start, end+1).join(' ')
  }
  if (op === 'shareHTML') return literal('phpParam', '{')
  if (op === 'pcHTML') return literal('dataFromSmarty', '[')
  const start = assignments.get('global')
  if (start != null && t[start] !== '{') invalid()
  const entries = start == null ? [] : fields(start, true)
  if (entries.some(([key]) => key === 'data') || assignments.get('global.data') < start) invalid()
  for (const [key, pos] of assignments) {
    if (key.startsWith('global.') && key !== 'global.data') entries.push([key.slice(7), pos])
  }
  const data = metadata(entries)
  data.img = data.pic
  data.desc = decodeName(/id="specailIntroduceWrap">([\s\S]*?)<\/div>/.exec(p)?.[1])
  data.list = JSON.parse(literal('global.data', '['))
  return result(data)
}
if (op === 'comments') {
  return result(p.map(i => {
    let content = i.content ?? ''
    for (const at of i.atlist ?? []) content = content.replaceAll('[at=' + at.id + ']', '@' + at.name + ' ')
    const row = onlineComment(i.id, decodeName(content), i.user_name, i.user_pic, i.addtime, i.like?.likenum, [], undefined, i)
    return i.pcontent ? onlineComment(i.id, decodeName(i.pcontent), i.puser, null, null, null, [row]) : row
  }))
}
"""#
}

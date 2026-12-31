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
  const target = {specialHTML:'global', shareHTML:'phpParam', pcHTML:'dataFromSmarty'}[op]
  const roots = new Set(['window','globalThis','self','this'])
  const scripts = [...p.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(m => m[1]).filter(s => s != null)
  // 即使当前块不含完整的目标名，另一块定义的常量或转义键仍可能指向它。
  const active = [], other = [], possibleRoots = new Set(roots)
  for (const script of scripts) {
    let relevant = (!target || script.includes(target)) && marker.test(script)
    // 预筛只决定是否分词。普通变量间的赋值不应使整段无关脚本成为歌单数据。
    if (possibleRoots.size !== roots.size || [...roots].some(name => script.includes(name))) {
      for (const [, name, value] of script.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:\(+\s*)?([a-zA-Z_$][\w$]*)\s*(?:\)+\s*)?(?:[,;]|$)/gm)) {
        if (!possibleRoots.has(value)) continue
        possibleRoots.add(name)
        relevant = true
      }
      if (!relevant && script.includes('[')) {
        for (const [, name] of script.matchAll(/(?:^|[^\w$])([\w$]+)\s*(?:\?\.\s*)?(?=\[)/g)) {
          if (possibleRoots.has(name)) { relevant = true; break }
        }
      }
    }
    if (relevant) active.push(script)
    else other.push(script)
  }
  const source = scripts.length ? active.join('\n;\n') : p.replace(/<!--[\s\S]*?-->/g, '')
  const tokenize = text => text.match(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\w$]+|===?|=>|\?\.|[\n\r\u2028\u2029]|\S/g) || []
  const t = [], breaks = new Set()
  for (const token of tokenize(source)) {
    if (token.startsWith('//') || token.startsWith('/*') || /^\s$/.test(token)) {
      if (/[\n\r\u2028\u2029]/.test(token)) breaks.add(t.length)
    } else t.push(token)
  }
  const invalid = () => { throw Error('无效或不唯一的酷狗歌单数据') }
  const ends = new Map(), stack = [], depth = new Uint32Array(t.length)
  const opening = { '}':'{', ']':'[', ')':'(' }
  for (let i = 0; i < t.length; i++) {
    depth[i] = stack.length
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
  // 只有遇到可能跳过的声明才统计引用。普通静态页无需对无关脚本和整份曲目表再分词。
  let uses
  const interpolated = token => token.startsWith('\x60') && token.includes('\x24{')
  function note(name) {
    uses.set(name, (uses.get(name) || 0) + 1)
  }
  function countNames(tokens, declarations) {
    for (let i = 0; i < tokens.length; i++) {
      let name = tokens[i]
      if (interpolated(name)) {
        for (const word of name.match(/[a-zA-Z_$][\w$]*/g) || []) note(word)
        continue
      }
      if (tokens[i+1] === ':' && ['{', ','].includes(tokens[i-1])) continue
      if (declarations && ['const','let','var','function'].includes(tokens[i-1])) declarations.add(name)
      if (['.', '?.'].includes(tokens[i+1]) && tokens[i+2] === 'hash' &&
          [';', ',', ')', '==='].includes(tokens[i+3]) && !['delete','+','-'].includes(tokens[i-1])) continue
      if (tokens[i-1] === '[' && /^['"]/.test(name) && tokens[i+1] === ']' &&
          (/^[\w$]/.test(tokens[i-2] || '') || ['?.',')',']'].includes(tokens[i-2]))) name = propertyName(name)
      if (/^[a-zA-Z_$][\w$]*$/.test(name)) note(name)
    }
  }
  function unused(name) {
    if (!uses) {
      uses = new Map()
      const declarations = new Set()
      countNames(t, declarations)
      // 只在少量名称时使用子串预筛，避免大量声明与脚本两两相乘。
      const names = [...declarations]
      for (const script of other) {
        if (names.length <= 8 && !script.includes('\\') && !names.some(n => script.includes(n))) continue
        countNames(tokenize(script))
      }
    }
    return uses.get(name) === 1
  }
  function unusedFunctionEnd(i) {
    let name, params, body
    if (t[i] === 'function' && (i === 0 || [';', '{', '}'].includes(t[i-1]))) {
      name = t[i+1]
      params = i+2
    } else if (t[i-1] === '{' && t[i-2] === '=' && t[i-4] === 'const' && t[i+1] === '(' &&
               (!t[ends.get(i-1)+1] || t[ends.get(i-1)+1] === ';')) {
      // 方法可被 new、类型转换、序列化或动态下标隐式调用。仅跳过未使用的常量对象中的样例。
      name = t[i-3]
      params = i+1
    } else if (['var','let','const'].includes(t[i]) && t[i+2] === '=') {
      name = t[i+1]
      if (t[i+3] === 'function') {
        params = t[i+4] === '(' ? i+4 : i+5
      } else {
        const arrow = t[i+3] === '(' ? ends.get(i+3)+1 : i+4
        if (t[arrow] !== '=>') return
        body = arrow+1
      }
    } else return
    if (!unused(name)) return
    if (params != null) {
      if (t[params] !== '(') return
      body = ends.get(params)+1
      if (t[body] !== '{') return
    }
    if (t[body] === '{') {
      const end = ends.get(body)
      if (!['(', '[', '.', '?.'].includes(t[end+1]) && !t[end+1]?.startsWith('\x60')) return end
    } else {
      // 换行可能触发自动分号插入，不跨行吞掉下一条页面赋值。
      for (let j = body; j < t.length; j++) {
        if (j > body && breaks.has(j)) return j-1
        if (ends.has(j)) j = ends.get(j)
        else if (t[j] === ';' || t[j] === ',') return j-1
      }
      return t.length-1
    }
  }
  // 只展开包住整个静态成员路径的括号。动态下标、列表变更和引用转交无法证明快照完整。
  const rootAliases = new Set()
  const constants = new Map()
  function projectionEnd(pos) {
    if (t[pos] !== '(') invalid()
    const grouped = t[pos+1] === '('
    const param = t[grouped ? pos+2 : pos+1]
    const arrow = grouped ? pos+4 : pos+2
    if ((grouped && t[pos+3] !== ')') || !/^[a-zA-Z_$][\w$]*$/.test(param) ||
        t[arrow] !== '=>' || t[arrow+1] !== param || t[arrow+2] !== '.' ||
        !/^[a-zA-Z_$][\w$]*$/.test(t[arrow+3]) || ends.get(pos) !== arrow+4) invalid()
    return arrow+5
  }
  function pageAssignment(i) {
    const alias = rootAliases.has(t[i])
    if (t[i+1] === ':' || (t[i] !== target && !roots.has(t[i]) && !alias)) return
    let left = i, next = i+1
    function ungroup() {
      while (t[left-1] === '(' && ends.get(left-1) === next) { left--; next++ }
    }
    function member() {
      ungroup()
      if (t[next] === '?.' && t[next+1] === '[') next++
      if (t[next] === '.' || t[next] === '?.') {
        if (t[next+1] === '(') invalid()
        next += 2
        if (t[next] === '\\' || t[next-1] === '\\') invalid()
        return t[next-1]
      }
      if (t[next] === '[') {
        const literal = depth[i] === 0 && ends.get(next) === next+2 && constants.get(t[next+1])
        const key = literal ? propertyName(literal) : staticKey(next)
        next += 3
        return key
      }
    }
    let root = alias ? 'window' : t[i]
    ungroup()
    if (roots.has(root) && depth[left] === 0 && t[left-1] === '=' &&
        ['const', 'let', 'var', ','].includes(t[left-3]) &&
        (!t[next] || [';', ','].includes(t[next]) || (breaks.has(next) && !['.', '?.', '[', '('].includes(t[next])))) {
      rootAliases.add(t[left-2])
      return
    }
    while (roots.has(root)) {
      root = member()
      if (root === 'this') return
    }
    if (root !== target) return
    const field = member()
    ungroup()
    if (t[left-1] === 'delete' || (['+', '-'].includes(t[left-1]) && t[left-2] === t[left-1])) invalid()
    if (op !== 'specialHTML' && field != null && ['=', '('].includes(t[next])) invalid()
    let read = false
    if (field === 'data' && ['.', '?.', '[', '('].includes(t[next])) {
      // 只接受长度、固定下标和只取单个属性的投影。不能把数组或成员传给未知的修改方。
      if (t[next] === '?.' && t[next+1] === '[') next++
      if (t[next] === '[' && ends.get(next) === next+2 && /^\d+$/.test(t[next+1])) {
        next += 3
        ungroup()
        if (['.', '?.'].includes(t[next]) && t[next+1] === 'hash') next += 2
        else {
          if (t[left-1] === '=' && (t[left-3] !== 'const' || !unused(t[left-2]))) invalid()
          if (['(', ','].includes(t[left-1])) invalid()
        }
      } else {
        const key = member()
        if (key === 'map') next = projectionEnd(next)
        else if (key !== 'length') invalid()
      }
      ungroup()
      if (['=', '.', '?.', '[', '('].includes(t[next])) invalid()
      read = true
    }
    if (t[next] !== '=') {
      const logical = ['&', '|'].includes(t[next]) && t[next+1] === t[next] && t[next+2] !== '='
      if (!read && !logical && (field == null || field === 'data') && ['(', '=', ','].includes(t[left-1])) invalid()
      if (!logical && ['+', '-', '*', '/', '%', '|', '&', '?', '^', '<', '>'].includes(t[next]) &&
          (t[next+1] === '=' || t[next+1] === t[next])) invalid()
      return
    }
    // 条件块、回调或立即调用表达式里的写入不能证明页面顶层的最终值。
    if (alias) invalid()
    const start = ['var','let','const'].includes(t[left-1]) ? left-1 : left
    if (depth[left] !== 0 || (start > 0 && ![';', '}'].includes(t[start-1]) && !breaks.has(start))) invalid()
    if ([')', '=>', 'else', 'do'].includes(t[start-1])) invalid()
    return [field == null ? target : target + '.' + field, next+1]
  }
  const assignments = new Map(), targets = []
  for (let i = 0; i < t.length; i++) {
    if (t[i-1] === '.' || t[i-1] === '?.') continue
    if (interpolated(t[i])) {
      const remaining = t[i].replace(/\$\{\s*(?:(?:window|globalThis|self)\.)?global\.(?:data\.length|songcount)\s*\}/g, '')
      if (marker.test(remaining)) invalid()
    }
    if (depth[i] === 0 && t[i] === 'const' && t[i+2] === '=' && /^['"]/.test(t[i+3]) &&
        (!t[i+4] || t[i+4] === ';')) constants.set(t[i+1], t[i+3])
    const end = unusedFunctionEnd(i)
    if (end != null) { i = end; continue }
    if (op === 'shareId') {
      if (t[i] !== '{') continue
      const entries = fields(i)
      if (entries.some(([key]) => ['global_collection_id','global_specialid','encode_gic','encode_src_gid'].includes(key))) {
        targets.push(metadata(fields(i, true)))
      }
      continue
    }
    const entry = pageAssignment(i)
    if (!entry) continue
    const [key, pos] = entry
    if (assignments.has(key)) invalid()
    assignments.set(key, pos)
    // 列表字面量还要经过完整 JSON 解析，内部没有页面赋值。
    if ((key === 'global.data' || key === 'dataFromSmarty') && t[pos] === '[') i = ends.get(pos)
  }
  if (op === 'shareId') {
    if (targets.length !== 1) invalid()
    return result(targets[0])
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

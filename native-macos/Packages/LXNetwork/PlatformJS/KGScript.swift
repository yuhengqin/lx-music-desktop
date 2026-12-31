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
  // 只读静态字面量，不执行页面脚本。使用有状态词法器区分注释、字符串、正则字面量与模板插值。
  const invalid = () => { throw Error('无效或不唯一的酷狗歌单数据') }
  const marker = {specialHTML:/\bglobal\b/, shareHTML:/\bphpParam\b/, pcHTML:/\bdataFromSmarty\b/,
    shareId:/global_collection_id|global_specialid|encode_gic|encode_src_gid/}[op]
  const target = {specialHTML:'global', shareHTML:'phpParam', pcHTML:'dataFromSmarty'}[op]
  const roots = new Set(['window','globalThis','self','this'])
  const regexPrev = new Set([
    '(','[','{','}','${',',',';',':','?','=','==','===','!=','!==','=>',
    '+','-','*','/','%','&','|','^','!','~','<','>','&&','||','??',
    '+=','-=','*=','/=','%=','&=','|=','^=','&&=','||=','??=','**','**=','<<','>>','>>>','<<=','>>=','>>>=','<=','>=',
    'return','throw','case','in','of','typeof','void','delete','new','else','do','yield','await'
  ])
  const multiOps = [
    '>>>=','===','!==','&&=','||=','??=','**=','<<=','>>=',
    '=>','?.','==','!=','&&','||','??','++','--','+=','-=','*=','/=','%=','&=','|=','^=','<=','>=','**','<<','>>'
  ]
  const compoundOps = new Set(['+=','-=','*=','/=','%=','&=','|=','^=','&&=','||=','??=','**=','<<=','>>=','>>>=','++','--'])
  function lex(text, recordBreaks) {
    const tokens = [], breaks = recordBreaks ? new Set() : null, tplBraces = []
    let i = 0, n = text.length, sawBreak = false
    const emit = tok => {
      if (breaks && sawBreak) breaks.add(tokens.length)
      sawBreak = false
      tokens.push(tok)
    }
    const isIdStart = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
    const isIdPart = c => isIdStart(c) || (c >= 48 && c <= 57)
    const isDigit = c => c >= 48 && c <= 57
    const isBreak = c => c === 10 || c === 13 || c === 8232 || c === 8233
    const scanTemplate = isHead => {
      const start = i
      if (isHead) i++
      while (i < n) {
        const c = text.charCodeAt(i)
        if (c === 92) { i += 2; continue }
        if (c === 96) {
          i++
          if (isHead) emit(text.slice(start, i))
          return
        }
        if (c === 36 && text.charCodeAt(i + 1) === 123) {
          if (isHead) emit('\x60')
          tplBraces.push(0)
          emit('\x24{')
          i += 2
          return
        }
        i++
      }
      invalid()
    }
    while (i < n) {
      const c = text.charCodeAt(i)
      if (c === 32 || c === 9 || c === 11 || c === 12 || c === 160) { i++; continue }
      if (isBreak(c)) { sawBreak = true; i++; continue }
      // JSON 与结构分隔符走快路径，减少大歌单在运算符表上的循环开销。
      if (c === 123) {
        if (tplBraces.length) tplBraces[tplBraces.length - 1]++
        emit('{'); i++; continue
      }
      if (c === 125) {
        if (tplBraces.length) {
          if (tplBraces[tplBraces.length - 1] === 0) {
            tplBraces.pop()
            emit('}'); i++
            scanTemplate(false)
            continue
          }
          tplBraces[tplBraces.length - 1]--
        }
        emit('}'); i++; continue
      }
      if (c === 91 || c === 93 || c === 40 || c === 41 || c === 58 || c === 44 || c === 59) {
        emit(text[i++]); continue
      }
      if (c === 34 || c === 39) {
        const start = i++
        let closed = false
        while (i < n) {
          const sc = text.charCodeAt(i)
          if (sc === 92) { i += 2; continue }
          if (sc === c) { i++; closed = true; break }
          i++
        }
        if (!closed) invalid()
        emit(text.slice(start, i))
        continue
      }
      if (c === 47) {
        const next = text.charCodeAt(i + 1)
        if (next === 47) {
          i += 2
          while (i < n && !isBreak(text.charCodeAt(i))) i++
          continue
        }
        if (next === 42) {
          i += 2
          let closed = false
          while (i < n) {
            const cc = text.charCodeAt(i)
            if (isBreak(cc)) sawBreak = true
            if (cc === 42 && text.charCodeAt(i + 1) === 47) { i += 2; closed = true; break }
            i++
          }
          if (!closed) invalid()
          continue
        }
        const prev = tokens[tokens.length - 1]
        if (prev == null || regexPrev.has(prev)) {
          let j = i + 1, inClass = false, closed = false
          while (j < n) {
            const rc = text.charCodeAt(j)
            if (isBreak(rc)) break
            if (rc === 92) {
              if (j + 1 >= n || isBreak(text.charCodeAt(j + 1))) break
              j += 2; continue
            }
            if (rc === 91) inClass = true
            else if (rc === 93) inClass = false
            else if (rc === 47 && !inClass) { j++; closed = true; break }
            j++
          }
          if (closed) {
            while (j < n && isIdStart(text.charCodeAt(j))) j++
            emit('/re/')
            i = j
            continue
          }
        }
      }
      if (c === 96) { scanTemplate(true); continue }
      const prev = tokens[tokens.length - 1]
      if (isDigit(c) || (c === 45 && isDigit(text.charCodeAt(i + 1)) && (prev == null || regexPrev.has(prev)))) {
        const start = i
        if (c === 45) i++
        while (i < n && isDigit(text.charCodeAt(i))) i++
        if (text.charCodeAt(i) === 46 && isDigit(text.charCodeAt(i + 1))) {
          i++
          while (i < n && isDigit(text.charCodeAt(i))) i++
        }
        if (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69) {
          let j = i + 1
          if (text.charCodeAt(j) === 43 || text.charCodeAt(j) === 45) j++
          if (isDigit(text.charCodeAt(j))) {
            i = j
            while (i < n && isDigit(text.charCodeAt(i))) i++
          }
        }
        emit(text.slice(start, i))
        continue
      }
      if (isIdStart(c)) {
        const start = i++
        while (i < n && isIdPart(text.charCodeAt(i))) i++
        emit(text.slice(start, i))
        continue
      }
      let matchedOp = null
      for (let k = 0; k < multiOps.length; k++) {
        if (text.startsWith(multiOps[k], i)) { matchedOp = multiOps[k]; break }
      }
      if (matchedOp) { emit(matchedOp); i += matchedOp.length; continue }
      emit(text[i++])
    }
    return { tokens, breaks }
  }

  const scripts = [...p.matchAll(/<!--[\s\S]*?-->|<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)]
    .map(m => m[1]).filter(s => s != null)
  // 即使当前块不含完整的目标名，另一块定义的常量、别名或转义键仍可能指向它。
  const active = [], other = [], possibleRoots = new Set(roots)
  for (const script of scripts) {
    let relevant = (!target || script.includes(target)) && marker.test(script)
    if ([...possibleRoots].some(name => script.includes(name))) {
      // var self = this 不引入新别名，避免把常见打包脚本整块纳入分词。
      for (const [, name, value] of script.matchAll(/(?:^|[^\w$.])([a-zA-Z_$][\w$]*)\s*=\s*(?:\(+\s*)?(?:(?:window|globalThis|self|this)\s*\.\s*)*([a-zA-Z_$][\w$]*)(?!\s*(?:\.|\?\.|\[|\())/g)) {
        if (!possibleRoots.has(value) || possibleRoots.has(name)) continue
        possibleRoots.add(name)
        relevant = true
      }
      if (!relevant && script.includes('[')) {
        for (const match of script.matchAll(/(?:^|[^\w$.])([a-zA-Z_$][\w$]*)\s*(?:\?\.\s*)?\[/g)) {
          const name = match[1]
          if (!possibleRoots.has(name)) continue
          if (name === 'this' && /^\s*return\s+this\s*\[\s*[a-zA-Z_$][\w$]*\s*\]\s*;/.test(script.slice(Math.max(0, match.index - 12)))) continue
          relevant = true
          break
        }
      }
      if (!relevant && script.includes('\\')) {
        for (const name of possibleRoots) {
          if (name !== 'this' && script.includes(name)) { relevant = true; break }
        }
      }
    }
    if (relevant) active.push(script)
    else other.push(script)
  }
  const source = scripts.length ? active.join('\n;\n') : p.replace(/<!--[\s\S]*?-->/g, '')
  const { tokens: t, breaks } = lex(source, true)
  function groupIndex(tokens, depth, braceDepth) {
    const ends = new Map(), stack = [], enclosing = new Int32Array(tokens.length)
    const opening = { '}':'{', ']':'[', ')':'(' }
    let curBrace = 0
    for (let i = 0; i < tokens.length; i++) {
      if (depth) depth[i] = stack.length
      if (braceDepth) braceDepth[i] = curBrace
      enclosing[i] = stack.length ? stack[stack.length - 1] : -1
      const token = tokens[i]
      if (token === '{' || token === '\x24{') { stack.push(i); curBrace++ }
      else if (token === '[' || token === '(') stack.push(i)
      else if (Object.hasOwn(opening, token)) {
        const start = stack.pop()
        if (start == null) invalid()
        if (tokens[start] !== opening[token] && !(token === '}' && tokens[start] === '\x24{')) invalid()
        if (token === '}') curBrace--
        ends.set(start, i)
      }
    }
    if (stack.length) invalid()
    return { ends, enclosing }
  }
  const depth = new Uint32Array(t.length), braceDepth = new Uint32Array(t.length)
  const groups = groupIndex(t, depth, braceDepth)
  const { ends, enclosing } = groups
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
  // 只有遇到可能跳过的声明才统计引用。模板插值已在词法阶段拆成常规词元。
  let uses
  function note(name) {
    uses.set(name, (uses.get(name) || 0) + 1)
  }
  function countNames(tokens, declarations) {
    let index = tokens === t ? groups : null
    for (let i = 0; i < tokens.length; i++) {
      let name = tokens[i]
      if (tokens[i+1] === ':' && ['{', ','].includes(tokens[i-1])) continue
      if (declarations && ['const','let','var','function'].includes(tokens[i-1])) declarations.add(name)
      if (['.', '?.'].includes(tokens[i+1]) && tokens[i+2] === 'hash') {
        // 只有纯读取可忽略。先剥掉包围整个成员的括号，再检查赋值和解构。
        index ??= groupIndex(tokens)
        let left = i, next = i+3
        while (tokens[left-1] === '(' && index.ends.get(left-1) === next) { left--; next++ }
        const after = tokens[next]
        const badPrev = ['delete','++','--'].includes(tokens[left-1])
        const badNext = ['=','('].includes(after) || compoundOps.has(after) || isLoopTarget(left, next, tokens)
        if (!badPrev && !badNext && !isDestructuringTarget(left, tokens, index)) continue
      }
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
      const names = [...declarations]
      for (const script of other) {
        if (names.length <= 8 && !script.includes('\\') && !names.some(n => script.includes(n))) continue
        countNames(lex(script, false).tokens)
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
      for (let j = body; j < t.length; j++) {
        if (j > body && breaks.has(j)) return j-1
        if (ends.has(j)) j = ends.get(j)
        else if (t[j] === ';' || t[j] === ',') return j-1
      }
      return t.length-1
    }
  }
  // 白名单守卫：只接受静态属性写入、确定声明的全局根别名和受限只读表达式。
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
  function isLoopTarget(left, next, tokens = t) {
    // hash in cache 是读取，只有位于 for 头部时才会向左侧写入键。
    if (!['in','of'].includes(tokens[next]) || tokens[left-1] !== '(') return false
    return tokens[left-2] === 'for' || (tokens[left-2] === 'await' && tokens[left-3] === 'for')
  }
  function isDestructuringTarget(pos, tokens = t, { ends, enclosing } = groups) {
    let p = enclosing[pos]
    while (p >= 0 && (tokens[p] === '[' || tokens[p] === '{')) {
      // cache[first.hash] 的赋值目标是缓存项。独立的 [first.hash] 则可能是解构目标。
      const prev = tokens[p-1]
      if (tokens[p] === '[' && /^[a-zA-Z_$][\w$]*$/.test(prev || '') && !regexPrev.has(prev) &&
          !['let','var','const','break','continue','debugger','default','instanceof','extends'].includes(prev)) return false
      let close = ends.get(p)
      while (enclosing[p] >= 0 && tokens[enclosing[p]] === '(' && ends.get(enclosing[p]) === close + 1) {
        p = enclosing[p]; close++
      }
      if (tokens[close+1] === '=' || isLoopTarget(p, close+1, tokens)) return true
      p = enclosing[p]
    }
    return false
  }
  function inConditionGuard(left, next) {
    const p = enclosing[left]
    if (p < 0 || t[p] !== '(' || !['if','while'].includes(t[p - 1])) return false
    const okPrev = ['(','!','&&','||','typeof'].includes(t[left - 1])
    const okNext = [')','&&','||','===','!==','==','!='].includes(t[next])
    return okPrev && okNext
  }
  function pageAssignment(i) {
    const alias = rootAliases.has(t[i])
    if (t[i+1] === ':' || (t[i] !== target && !roots.has(t[i]) && !alias)) return
    let left = i, next = i+1
    function ungroup() {
      while (t[left-1] === '(' && ends.get(left-1) === next) { left--; next++ }
    }
    function member(allowSafeThisRead = false) {
      ungroup()
      if (t[next] === '?.' && t[next+1] === '[') next++
      if (t[next] === '.' || t[next] === '?.') {
        if (t[next+1] === '(') invalid()
        next += 2
        if (t[next] === '\\' || t[next-1] === '\\') invalid()
        return t[next-1]
      }
      if (t[next] === '[') {
        if (allowSafeThisRead && ends.get(next) === next+2 && /^[a-zA-Z0-9_$]+$/.test(t[next+1])) {
          const after = t[next+3]
          const safePrev = !['=','(',','].includes(t[left-1])
          const safeNext = !after || [';',',',')','}','&&','||','===','!==','==','!='].includes(after)
          if (safePrev && safeNext) { next += 3; return null }
        }
        const literal = depth[i] === 0 && ends.get(next) === next+2 && constants.get(t[next+1])
        const key = literal ? propertyName(literal) : staticKey(next)
        next += 3
        return key
      }
    }
    let root = alias ? 'window' : t[i]
    const startedThis = t[i] === 'this'
    ungroup()
    while (roots.has(root)) {
      if (!['.','?.','['].includes(t[next])) break
      const prop = member(root === 'this' && braceDepth[i] > 0)
      if (prop === null) return
      root = prop
      if (root === 'this') return
    }
    ungroup()
    if (roots.has(root)) {
      // 仅允许顶层简单标识符承接裸全局根别名，拒绝函数传参、解构与逻辑表达式逃逸。
      if (depth[left] === 0 && t[left-1] === '=' && /^[a-zA-Z_$][\w$]*$/.test(t[left-2]) &&
          (!t[next] || [';',','].includes(t[next]) || (breaks.has(next) && !['.','?.','[','('].includes(t[next])))) {
        rootAliases.add(t[left-2])
        return
      }
      if (startedThis && braceDepth[left] > 0) return
      if (['typeof','void','!'].includes(t[left-1]) || inConditionGuard(left, next) ||
          ['===','!==','==','!='].includes(t[next]) || ['===','!==','==','!='].includes(t[left-1])) return
      invalid()
    }
    if (root !== target) return
    const field = member()
    ungroup()
    if (t[left-1] === 'delete' || ['++','--'].includes(t[left-1])) invalid()
    if (op !== 'specialHTML' && field != null && ['=','(','?.','.','['].includes(t[next])) invalid()
    let read = false
    if (field === 'data' && ['.','?.','[','('].includes(t[next])) {
      if (t[next] === '?.' && t[next+1] === '[') next++
      if (t[next] === '[' && ends.get(next) === next+2 && /^\d+$/.test(t[next+1])) {
        next += 3
        ungroup()
        if (['.','?.'].includes(t[next]) && t[next+1] === 'hash') next += 2
        else {
          if (t[left-1] === '=' && (t[left-3] !== 'const' || !unused(t[left-2]))) invalid()
          if (['(',','].includes(t[left-1])) invalid()
        }
      } else {
        const key = member()
        if (key === 'map') next = projectionEnd(next)
        else if (key !== 'length') invalid()
      }
      ungroup()
      if (['=','.','?.','[','('].includes(t[next])) invalid()
      read = true
    }
    if (t[next] !== '=') {
      if (compoundOps.has(t[next])) invalid()
      if (isLoopTarget(left, next) || isDestructuringTarget(left)) invalid()
      if (!read && (field == null || field === 'data')) {
        if (['typeof','void','!'].includes(t[left-1]) || inConditionGuard(left, next)) return
        invalid()
      }
      return
    }
    // 条件块、回调或别名里的写入不能证明页面顶层的最终值。
    if (alias) invalid()
    const start = ['var','let','const'].includes(t[left-1]) ? left-1 : left
    if (depth[left] !== 0 || (start > 0 && ![';', '}'].includes(t[start-1]) && !breaks.has(start))) invalid()
    if ([')', '=>', 'else', 'do'].includes(t[start-1])) invalid()
    return [field == null ? target : target + '.' + field, next+1]
  }
  const assignments = new Map(), targets = []
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\') invalid()
    if (t[i-1] === '.' || t[i-1] === '?.') continue
    if (depth[i] === 0 && t[i] === 'const' && t[i+2] === '=' && /^['"]/.test(t[i+3]) &&
        (!t[i+4] || t[i+4] === ';' || breaks.has(i+4))) constants.set(t[i+1], t[i+3])
    const end = unusedFunctionEnd(i)
    if (end != null) { i = end; continue }
    if (op === 'shareId') {
      if (t[i] !== '{') continue
      const entries = fields(i)
      if (entries.some(([key]) => ['global_collection_id','global_specialid','encode_gic','encode_src_gid'].includes(key))) {
        targets.push(i)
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
    // 只沿目标的包含路径收集直接属性。逐层交给宿主核对，保留外层失败状态和数量，排除旁支。
    const layers = [metadata(fields(targets[0], true))]
    for (let i = enclosing[targets[0]]; i >= 0; i = enclosing[i]) {
      // 函数体等语句块也用花括号，只有声明了直接属性的对象才是候选。
      if (t[i] === '{' && fields(i).length) layers.push(metadata(fields(i, true)))
    }
    return result(layers)
  }
  function literalStart(key, opening) {
    const start = assignments.get(key)
    if (start == null) throw Error('缺少字段 ' + key)
    const end = ends.get(start)
    if (t[start] !== opening || end == null || (t[end+1] && t[end+1] !== ';')) invalid()
    return start
  }
  function literal(key, opening) {
    const start = literalStart(key, opening)
    return t.slice(start, ends.get(start)+1).join(' ')
  }
  if (op === 'shareHTML') return literal('phpParam', '{')
  if (op === 'pcHTML') return literal('dataFromSmarty', '[')
  const start = assignments.has('global') ? literalStart('global', '{') : null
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

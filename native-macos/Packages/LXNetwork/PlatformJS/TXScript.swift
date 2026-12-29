// 纯函数沿用旧版 tx 平台的字段及计时规则，宿主只提供字节运算。
extension PlatformScripts {
    static let tx = #"""
const onlineSource = 'tx'
if (op === 'boards') {
  return result([
    ["4","流行指数榜"],
    ["26","热歌榜"],
    ["27","新歌榜"],
    ["62","飙升榜"],
    ["58","说唱榜"],
    ["57","喜力电音榜"],
    ["28","网络歌曲榜"],
    ["5","内地榜"],
    ["3","欧美榜"],
    ["59","香港地区榜"],
    ["16","韩国榜"],
    ["60","抖快榜"],
    ["29","影视金曲榜"],
    ["17","日本榜"],
    ["52","腾讯音乐人原创榜"],
    ["36","K歌金曲榜"],
    ["61","台湾地区榜"],
    ["63","DJ舞曲榜"],
    ["64","综艺新歌榜"],
    ["65","国风热歌榜"],
    ["67","听歌识曲榜"],
    ["72","动漫音乐榜"],
    ["73","游戏音乐榜"],
    ["75","有声榜"],
    ["131","校园音乐人排行榜"]
  ].map(([bangid, name]) => ({id: onlineSource + '__' + bangid, bangid, name, source: onlineSource})))
}
const PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19]
const PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5]
const SCRAMBLE_VALUES = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]
if (op === 'zzcSign') {
  const hash = host('sha1', p)
  const pick = indexes => indexes.map(i => hash[i]).join('')
  const mask = SCRAMBLE_VALUES.map((n, i) => n ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16))
  return result(('zzc' + pick(PART_1_INDEXES) + base64(hex(mask)).replace(/[\\/+=]/g, '') + pick(PART_2_INDEXES)).toLowerCase())
}
const search = {
  handleResult(rawList) {
    const list = []
    rawList.forEach(item => {
      const online = op === 'listTracks' || op === 'boardTracks'
      if (!online && !item.file?.media_mid) return

      let types = []
      let _types = {}
      const file = item.file ?? {}
      if (online ? file.size_128mp3 > 0 : file.size_128mp3 != 0) {
        let size = sizeFormate(file.size_128mp3)
        types.push({ type: '128k', size })
        _types['128k'] = {
          size,
        }
      }
      if (online ? file.size_320mp3 > 0 : file.size_320mp3 !== 0) {
        let size = sizeFormate(file.size_320mp3)
        types.push({ type: '320k', size })
        _types['320k'] = {
          size,
        }
      }
      if (online ? file.size_flac > 0 : file.size_flac !== 0) {
        let size = sizeFormate(file.size_flac)
        types.push({ type: 'flac', size })
        _types.flac = {
          size,
        }
      }
      if (online ? file.size_hires > 0 : file.size_hires !== 0) {
        let size = sizeFormate(file.size_hires)
        types.push({ type: 'flac24bit', size })
        _types.flac24bit = {
          size,
        }
      }
      let albumId = ''
      let albumName = ''
      if (item.album) {
        albumName = item.album.name
        albumId = item.album.mid
      }
      list.push({
        singer: formatSingerName(item.singer, 'name'),
        name: item.title,
        edition: item.title_extra,
        versionHints: [item.name, item.subtitle],
        recordingBytes: { hq: file.size_320mp3, lossless: [file.size_flac, file.size_hires] },
        albumName,
        albumId,
        source: 'tx',
        interval: online || item.interval ? formatPlayTime(item.interval) : null,
        songId: item.id,
        albumMid: item.album?.mid ?? '',
        strMediaMid: online && typeof file.media_mid !== 'string' ? undefined : file.media_mid,
        songmid: item.mid,
        img: (online ? !albumName || albumName === '空' : albumId === '' || albumId === '空')
          ? item.singer?.length ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg` : ''
          : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
        types,
        _types,
        typeUrl: {},
      })
    })
    return list
  },
}
if (op === 'parseSearch' || op === 'info' || op === 'listTracks' || op === 'boardTracks') {
  let items = p
  if (op === 'parseSearch') {
    const req = p['music.search.SearchCgiService'] ?? p.req
    if (!req) throw Error('缺少字段 req')
    if (p.code != 0 || req.code != 0) throw Error('无效的 QQ 音乐搜索状态')
    items = req.data?.body?.song?.list ?? []
  }
  return result(items.map(item => search.handleResult([item])[0] ?? null))
}

// 沿用 tx/qrcDecode.js 的非标准 S 盒，不能以系统标准 3DES 替换。
const DES_ENCRYPT = 1
const DES_DECRYPT = 0

const sbox = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 15, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 10, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
]

const key_rnd_shift = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1]
const key_perm_c = [
  56, 48, 40, 32, 24, 16, 8, 0, 57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35,
]
const key_perm_d = [
  62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 60, 52, 44, 36, 28, 20, 12, 4, 27, 19, 11, 3,
]
const key_compression = [
  13, 16, 10, 23, 0, 4, 2, 27, 14, 5, 20, 9, 22, 18, 11, 3, 25, 7, 15, 6, 26, 19, 12, 1, 40, 51, 30, 36, 46,
  54, 29, 39, 50, 44, 32, 47, 43, 48, 38, 55, 33, 52, 45, 41, 49, 35, 28, 31,
]

const bitnum = (a, b, c) => (((a[((b / 32) | 0) * 4 + 3 - (((b % 32) / 8) | 0)] >>> (7 - (b % 8))) & 1) << c) >>> 0

const bitnum_intr = (a, b, c) => (((a >>> (31 - b)) & 1) << c) >>> 0

const bitnum_intl = (a, b, c) => (((((a << b) >>> 0) & 0x80000000) >>> 0) >>> c) >>> 0

const sbox_bit = a => (a & 32) | ((a & 31) >>> 1) | ((a & 1) << 4)

const initial_permutation = (input) => {
  const s0 = (
    bitnum(input, 57, 31) | bitnum(input, 49, 30) | bitnum(input, 41, 29) | bitnum(input, 33, 28) |
    bitnum(input, 25, 27) | bitnum(input, 17, 26) | bitnum(input, 9, 25) | bitnum(input, 1, 24) |
    bitnum(input, 59, 23) | bitnum(input, 51, 22) | bitnum(input, 43, 21) | bitnum(input, 35, 20) |
    bitnum(input, 27, 19) | bitnum(input, 19, 18) | bitnum(input, 11, 17) | bitnum(input, 3, 16) |
    bitnum(input, 61, 15) | bitnum(input, 53, 14) | bitnum(input, 45, 13) | bitnum(input, 37, 12) |
    bitnum(input, 29, 11) | bitnum(input, 21, 10) | bitnum(input, 13, 9) | bitnum(input, 5, 8) |
    bitnum(input, 63, 7) | bitnum(input, 55, 6) | bitnum(input, 47, 5) | bitnum(input, 39, 4) |
    bitnum(input, 31, 3) | bitnum(input, 23, 2) | bitnum(input, 15, 1) | bitnum(input, 7, 0)
  ) >>> 0
  const s1 = (
    bitnum(input, 56, 31) | bitnum(input, 48, 30) | bitnum(input, 40, 29) | bitnum(input, 32, 28) |
    bitnum(input, 24, 27) | bitnum(input, 16, 26) | bitnum(input, 8, 25) | bitnum(input, 0, 24) |
    bitnum(input, 58, 23) | bitnum(input, 50, 22) | bitnum(input, 42, 21) | bitnum(input, 34, 20) |
    bitnum(input, 26, 19) | bitnum(input, 18, 18) | bitnum(input, 10, 17) | bitnum(input, 2, 16) |
    bitnum(input, 60, 15) | bitnum(input, 52, 14) | bitnum(input, 44, 13) | bitnum(input, 36, 12) |
    bitnum(input, 28, 11) | bitnum(input, 20, 10) | bitnum(input, 12, 9) | bitnum(input, 4, 8) |
    bitnum(input, 62, 7) | bitnum(input, 54, 6) | bitnum(input, 46, 5) | bitnum(input, 38, 4) |
    bitnum(input, 30, 3) | bitnum(input, 22, 2) | bitnum(input, 14, 1) | bitnum(input, 6, 0)
  ) >>> 0
  return [s0, s1]
}

const inverse_permutation = (s0, s1, out) => {
  out[3] = (bitnum_intr(s1, 7, 7) | bitnum_intr(s0, 7, 6) | bitnum_intr(s1, 15, 5) | bitnum_intr(s0, 15, 4) | bitnum_intr(s1, 23, 3) | bitnum_intr(s0, 23, 2) | bitnum_intr(s1, 31, 1) | bitnum_intr(s0, 31, 0)) & 0xff
  out[2] = (bitnum_intr(s1, 6, 7) | bitnum_intr(s0, 6, 6) | bitnum_intr(s1, 14, 5) | bitnum_intr(s0, 14, 4) | bitnum_intr(s1, 22, 3) | bitnum_intr(s0, 22, 2) | bitnum_intr(s1, 30, 1) | bitnum_intr(s0, 30, 0)) & 0xff
  out[1] = (bitnum_intr(s1, 5, 7) | bitnum_intr(s0, 5, 6) | bitnum_intr(s1, 13, 5) | bitnum_intr(s0, 13, 4) | bitnum_intr(s1, 21, 3) | bitnum_intr(s0, 21, 2) | bitnum_intr(s1, 29, 1) | bitnum_intr(s0, 29, 0)) & 0xff
  out[0] = (bitnum_intr(s1, 4, 7) | bitnum_intr(s0, 4, 6) | bitnum_intr(s1, 12, 5) | bitnum_intr(s0, 12, 4) | bitnum_intr(s1, 20, 3) | bitnum_intr(s0, 20, 2) | bitnum_intr(s1, 28, 1) | bitnum_intr(s0, 28, 0)) & 0xff
  out[7] = (bitnum_intr(s1, 3, 7) | bitnum_intr(s0, 3, 6) | bitnum_intr(s1, 11, 5) | bitnum_intr(s0, 11, 4) | bitnum_intr(s1, 19, 3) | bitnum_intr(s0, 19, 2) | bitnum_intr(s1, 27, 1) | bitnum_intr(s0, 27, 0)) & 0xff
  out[6] = (bitnum_intr(s1, 2, 7) | bitnum_intr(s0, 2, 6) | bitnum_intr(s1, 10, 5) | bitnum_intr(s0, 10, 4) | bitnum_intr(s1, 18, 3) | bitnum_intr(s0, 18, 2) | bitnum_intr(s1, 26, 1) | bitnum_intr(s0, 26, 0)) & 0xff
  out[5] = (bitnum_intr(s1, 1, 7) | bitnum_intr(s0, 1, 6) | bitnum_intr(s1, 9, 5) | bitnum_intr(s0, 9, 4) | bitnum_intr(s1, 17, 3) | bitnum_intr(s0, 17, 2) | bitnum_intr(s1, 25, 1) | bitnum_intr(s0, 25, 0)) & 0xff
  out[4] = (bitnum_intr(s1, 0, 7) | bitnum_intr(s0, 0, 6) | bitnum_intr(s1, 8, 5) | bitnum_intr(s0, 8, 4) | bitnum_intr(s1, 16, 3) | bitnum_intr(s0, 16, 2) | bitnum_intr(s1, 24, 1) | bitnum_intr(s0, 24, 0)) & 0xff
}

const des_f = (state, key) => {
  const t1 = (
    bitnum_intl(state, 31, 0) | (((state & 0xF0000000) >>> 0) >>> 1) | bitnum_intl(state, 4, 5) |
    bitnum_intl(state, 3, 6) | (((state & 0x0F000000) >>> 0) >>> 3) | bitnum_intl(state, 8, 11) |
    bitnum_intl(state, 7, 12) | (((state & 0x00F00000) >>> 0) >>> 5) | bitnum_intl(state, 12, 17) |
    bitnum_intl(state, 11, 18) | (((state & 0x000F0000) >>> 0) >>> 7) | bitnum_intl(state, 16, 23)
  ) >>> 0
  const t2 = (
    bitnum_intl(state, 15, 0) | (((state & 0x0000F000) << 15) >>> 0) | bitnum_intl(state, 20, 5) |
    bitnum_intl(state, 19, 6) | (((state & 0x00000F00) << 13) >>> 0) | bitnum_intl(state, 24, 11) |
    bitnum_intl(state, 23, 12) | (((state & 0x000000F0) << 11) >>> 0) | bitnum_intl(state, 28, 17) |
    bitnum_intl(state, 27, 18) | (((state & 0x0000000F) << 9) >>> 0) | bitnum_intl(state, 0, 23)
  ) >>> 0

  const lrgstate = [
    (t1 >>> 24) & 0xFF, (t1 >>> 16) & 0xFF, (t1 >>> 8) & 0xFF,
    (t2 >>> 24) & 0xFF, (t2 >>> 16) & 0xFF, (t2 >>> 8) & 0xFF,
  ]
  for (let i = 0; i < 6; i++) lrgstate[i] ^= key[i]

  let s = (
    (sbox[0][sbox_bit(lrgstate[0] >>> 2)] << 28) |
    (sbox[1][sbox_bit(((lrgstate[0] & 0x03) << 4) | (lrgstate[1] >>> 4))] << 24) |
    (sbox[2][sbox_bit(((lrgstate[1] & 0x0F) << 2) | (lrgstate[2] >>> 6))] << 20) |
    (sbox[3][sbox_bit(lrgstate[2] & 0x3F)] << 16) |
    (sbox[4][sbox_bit(lrgstate[3] >>> 2)] << 12) |
    (sbox[5][sbox_bit(((lrgstate[3] & 0x03) << 4) | (lrgstate[4] >>> 4))] << 8) |
    (sbox[6][sbox_bit(((lrgstate[4] & 0x0F) << 2) | (lrgstate[5] >>> 6))] << 4) |
    sbox[7][sbox_bit(lrgstate[5] & 0x3F)]
  ) >>> 0

  return (
    bitnum_intl(s, 15, 0) | bitnum_intl(s, 6, 1) | bitnum_intl(s, 19, 2) | bitnum_intl(s, 20, 3) |
    bitnum_intl(s, 28, 4) | bitnum_intl(s, 11, 5) | bitnum_intl(s, 27, 6) | bitnum_intl(s, 16, 7) |
    bitnum_intl(s, 0, 8) | bitnum_intl(s, 14, 9) | bitnum_intl(s, 22, 10) | bitnum_intl(s, 25, 11) |
    bitnum_intl(s, 4, 12) | bitnum_intl(s, 17, 13) | bitnum_intl(s, 30, 14) | bitnum_intl(s, 9, 15) |
    bitnum_intl(s, 1, 16) | bitnum_intl(s, 7, 17) | bitnum_intl(s, 23, 18) | bitnum_intl(s, 13, 19) |
    bitnum_intl(s, 31, 20) | bitnum_intl(s, 26, 21) | bitnum_intl(s, 2, 22) | bitnum_intl(s, 8, 23) |
    bitnum_intl(s, 18, 24) | bitnum_intl(s, 12, 25) | bitnum_intl(s, 29, 26) | bitnum_intl(s, 5, 27) |
    bitnum_intl(s, 21, 28) | bitnum_intl(s, 10, 29) | bitnum_intl(s, 3, 30) | bitnum_intl(s, 24, 31)
  ) >>> 0
}

const des_crypt = (input, schedule, output) => {
  let [s0, s1] = initial_permutation(input)
  for (let i = 0; i < 15; i++) {
    const prev = s1
    s1 = (des_f(s1, schedule[i]) ^ s0) >>> 0
    s0 = prev
  }
  s0 = (des_f(s1, schedule[15]) ^ s0) >>> 0
  inverse_permutation(s0, s1, output)
}

const key_schedule = (key, mode) => {
  const schedule = Array.from({ length: 16 }, () => new Uint8Array(6))
  let c = 0
  let d = 0
  for (let i = 0; i < 28; i++) {
    c = (c | bitnum(key, key_perm_c[i], 31 - i)) >>> 0
    d = (d | bitnum(key, key_perm_d[i], 31 - i)) >>> 0
  }
  for (let i = 0; i < 16; i++) {
    c = ((((c << key_rnd_shift[i]) >>> 0) | (c >>> (28 - key_rnd_shift[i]))) & 0xFFFFFFF0) >>> 0
    d = ((((d << key_rnd_shift[i]) >>> 0) | (d >>> (28 - key_rnd_shift[i]))) & 0xFFFFFFF0) >>> 0
    const togen = mode === DES_DECRYPT ? 15 - i : i
    for (let j = 0; j < 24; j++) {
      schedule[togen][(j / 8) | 0] |= bitnum_intr(c, key_compression[j], 7 - (j % 8))
    }
    for (let j = 24; j < 48; j++) {
      schedule[togen][(j / 8) | 0] |= bitnum_intr(d, key_compression[j] - 27, 7 - (j % 8))
    }
  }
  return schedule
}

const tripledes_key_setup = (key, mode) => {
  if (mode === DES_ENCRYPT) {
    return [
      key_schedule(key.subarray(0, 8), DES_ENCRYPT),
      key_schedule(key.subarray(8, 16), DES_DECRYPT),
      key_schedule(key.subarray(16, 24), DES_ENCRYPT),
    ]
  }
  return [
    key_schedule(key.subarray(16, 24), DES_DECRYPT),
    key_schedule(key.subarray(8, 16), DES_ENCRYPT),
    key_schedule(key.subarray(0, 8), DES_DECRYPT),
  ]
}

const tripledes_crypt = (input, schedule, output) => {
  const buf = new Uint8Array(8)
  des_crypt(input, schedule[0], buf)
  des_crypt(buf, schedule[1], output)
  des_crypt(output, schedule[2], buf)
  output.set(buf)
}

const QRC_KEY = new Uint8Array([
  0x21, 0x40, 0x23, 0x29, 0x28, 0x2a, 0x24, 0x25, 0x31, 0x32, 0x33, 0x5a,
  0x58, 0x43, 0x21, 0x40, 0x21, 0x40, 0x23, 0x29, 0x28, 0x4e, 0x48, 0x4c,
])
const parseTools = {
  rxps: {
    info: /^{"/,
    lineTime: /^\[(\d+),\d+\]/,
    lineTime2: /^\[([\d:.]+)\]/,
    wordTime: /\(\d+,\d+\)/,
    wordTimeAll: /(\(\d+,\d+\))/g,
    timeLabelFixRxp: /(?:\.0+|0+)$/,
  },
  msFormat(timeMs) {
    if (Number.isNaN(timeMs)) return ''
    let ms = (timeMs % 1000).toString().padStart(3, '0')
    timeMs /= 1000
    let m = parseInt(timeMs / 60).toString().padStart(2, '0')
    timeMs %= 60
    let s = parseInt(timeMs).toString().padStart(2, '0')
    return `[${m}:${s}.${ms}]`
  },
  parseLyric(lrc) {
    lrc = lrc.trim()
    lrc = lrc.replace(/\r/g, '')
    if (!lrc) return { lyric: '', lxlyric: '' }
    const lines = lrc.split('\n')

    const lxlrcLines = []
    const lrcLines = []

    for (let line of lines) {
      line = line.trim()
      let result = this.rxps.lineTime.exec(line)
      if (!result) {
        if (line.startsWith('[offset')) {
          lxlrcLines.push(line)
          lrcLines.push(line)
        }
        if (this.rxps.lineTime2.test(line)) {
          lrcLines.push(line)
        }
        continue
      }

      const startMsTime = parseInt(result[1])
      const startTimeStr = this.msFormat(startMsTime)
      if (!startTimeStr) continue

      let words = line.replace(this.rxps.lineTime, '')

      lrcLines.push(`${startTimeStr}${words.replace(this.rxps.wordTimeAll, '')}`)

      let times = words.match(this.rxps.wordTimeAll)
      if (!times) continue
      times = times.map(time => {
        const result = /\((\d+),(\d+)\)/.exec(time)
        return `<${Math.trunc(Math.max(parseInt(result[1]) - startMsTime, 0))},${result[2]}>`
      })
      const wordArr = words.split(this.rxps.wordTime)
      const newWords = times.map((time, index) => `${time}${wordArr[index]}`).join('')
      lxlrcLines.push(`${startTimeStr}${newWords}`)
    }
    return {
      lyric: lrcLines.join('\n'),
      lxlyric: lxlrcLines.join('\n'),
    }
  },
  parseRlyric(lrc) {
    lrc = lrc.trim()
    lrc = lrc.replace(/\r/g, '')
    if (!lrc) return { lyric: '', lxlyric: '' }
    const lines = lrc.split('\n')

    const lrcLines = []

    for (let line of lines) {
      line = line.trim()
      let result = this.rxps.lineTime.exec(line)
      if (!result) continue

      const startMsTime = parseInt(result[1])
      const startTimeStr = this.msFormat(startMsTime)
      if (!startTimeStr) continue

      let words = line.replace(this.rxps.lineTime, '')

      lrcLines.push(`${startTimeStr}${words.replace(this.rxps.wordTimeAll, '')}`)
    }
    return lrcLines.join('\n')
  },
  removeTag(str) {
    return str.replace(/^[\S\s]*?LyricContent="/, '').replace(/"\/>[\S\s]*?$/, '')
  },
  getIntv(interval) {
    if (!interval) return 0
    if (!interval.includes('.')) interval += '.0'
    let arr = interval.split(/:|\./)
    while (arr.length < 3) arr.unshift('0')
    const [m, s, ms] = arr
    return parseInt(m) * 3600000 + parseInt(s) * 1000 + parseInt(ms)
  },
  fixRlrcTimeTag(rlrc, lrc) {
    const rlrcLines = rlrc.split('\n')
    let lrcLines = lrc.split('\n')
    let newLrc = []
    rlrcLines.forEach((line) => {
      const result = this.rxps.lineTime2.exec(line)
      if (!result) return
      const words = line.replace(this.rxps.lineTime2, '')
      if (!words.trim()) return
      const t1 = this.getIntv(result[1])

      while (lrcLines.length) {
        const lrcLine = lrcLines.shift()
        const lrcLineResult = this.rxps.lineTime2.exec(lrcLine)
        if (!lrcLineResult) continue
        const t2 = this.getIntv(lrcLineResult[1])
        if (Math.abs(t1 - t2) < 100) {
          newLrc.push(line.replace(this.rxps.lineTime2, lrcLineResult[0]))
          break
        }
      }
    })
    return newLrc.join('\n')
  },
  fixTlrcTimeTag(tlrc, lrc) {
    const tlrcLines = tlrc.split('\n')
    let lrcLines = lrc.split('\n')
    let newLrc = []
    tlrcLines.forEach((line) => {
      const result = this.rxps.lineTime2.exec(line)
      if (!result) return
      const words = line.replace(this.rxps.lineTime2, '')
      if (!words.trim()) return
      let time = result[1]
      if (time.includes('.')) {
        time += ''.padStart(3 - time.split('.')[1].length, '0')
      }
      const t1 = this.getIntv(time)

      while (lrcLines.length) {
        const lrcLine = lrcLines.shift()
        const lrcLineResult = this.rxps.lineTime2.exec(lrcLine)
        if (!lrcLineResult) continue
        const t2 = this.getIntv(lrcLineResult[1])
        if (Math.abs(t1 - t2) < 100) {
          newLrc.push(line.replace(this.rxps.lineTime2, lrcLineResult[0]))
          break
        }
      }
    })
    return newLrc.join('\n')
  },
  parse(lrc, tlrc, rlrc) {
    const info = {
      lyric: '',
      tlyric: '',
      rlyric: '',
      lxlyric: '',
    }
    if (lrc) {
      let { lyric, lxlyric } = this.parseLyric(this.removeTag(lrc))
      info.lyric = lyric
      info.lxlyric = lxlyric
    }
    if (rlrc) info.rlyric = this.fixRlrcTimeTag(this.parseRlyric(this.removeTag(rlrc)), info.lyric)
    if (tlrc) info.tlyric = this.fixTlrcTimeTag(tlrc, info.lyric)

    return info
  },
}
function unpack(cipher) {
  const encrypted = bytes(cipher)
  if (!encrypted.length) throw Error('无效的 QRC 分组长度')
  const schedule = tripledes_key_setup(QRC_KEY, DES_DECRYPT)
  const block = new Uint8Array(8)
  // 只解密完整分组，保留不足八字节的原始尾部一同送入 zlib。
  for (let i = 0; i + 8 <= encrypted.length; i += 8) {
    tripledes_crypt(encrypted.subarray(i, i + 8), schedule, block)
    encrypted.set(block, i)
  }
  const packed = hex(encrypted)
  const xml = inflate(packed, 'sync')
  if (!xml.trim()) throw Error('无效的 QRC 内容')
  if (xml.trimStart().startsWith('<')) {
    if (!/<QrcInfos\b[^>]*>[\s\S]*<LyricInfo\b[^>]*>[\s\S]*<Lyric_\d+\b[^>]*LyricContent="[\s\S]*?"\/>[\s\S]*<\/LyricInfo>\s*<\/QrcInfos>\s*$/.test(xml)) {
      throw Error('无效的 QRC 文档')
    }
  } else if (!/^\s*\[(?:\d+[:,]|offset:)/m.test(xml)) throw Error('无效的歌词时间')
  return {packed, xml}
}
function optionalLyric(cipher) {
  if (!cipher) return ''
  try { return unpack(cipher).xml } catch { return '' }
}
if (op === 'decodeQrc') {
  const main = unpack(p.lyric)
  const trans = optionalLyric(p.trans)
  const roma = optionalLyric(p.roma)
  const info = parseTools.parse(main.xml, parseTools.removeTag(trans), roma)
  if (!/^\[\d+:\d+/m.test(info.lyric)) throw Error('无效的 QRC 时间')
  return lyricResult(p.includeBytes ? {...main, ...info} : info)
}
if (op === 'period') {
  for (const tag of p.html.match(/<i\b[^>]*\bjs_icon_play\b[^>]*>/g) ?? []) {
    if (/data-tid="[^"]*\/(\d+)"/.exec(tag)?.[1] === p.id) return result(onlineId(/data-date="([^"]+)"/.exec(tag)?.[1]))
  }
  throw Error('缺少字段 period')
}
if (op === 'tags') {
  const tags = p.tags.flatMap(g => g.v_item.map(i => onlineTag(i.id, i.name, g.group_id, g.group_name)))
  const hotTag = Array.from(p.hot.matchAll(/class="c_bg_link js_tag_item" data-id="(\d+)">(.+?)<\/a>/g),
    m => onlineTag(m[1], m[2]))
  return result({tags, hotTag})
}
if (op === 'summaries') {
  return result(p.map(row => {
    const basic = (row.Playlist ?? row).basic
    const decode = v => row.Playlist ? decodeName(v) : v
    return onlineSummary(basic.tid, decode(basic.title), basic.cover?.medium_url || basic.cover?.default_url,
      decode(basic.creator?.nick), decodeName(basic.desc).replace(/<br>/g, '\n'), basic.play_cnt,
      basic.song_cnt, onlineDate(basic.modify_time * 1000))
  }))
}
if (op === 'comments' || op === 'hotComments') {
  const symbols = {
    "400846":[128536], "400874":[128564], "400825":[128515], "400847":[128537], "400835":[128525],
    "400873":[128563], "400836":[128526], "400867":[128557], "400832":[128522], "400837":[128527],
    "400875":[128555], "400831":[128521], "400855":[128545], "400823":[128516], "400862":[128552],
    "400844":[128534], "400841":[128531], "400830":[128520], "400828":[128518], "400833":[128523],
    "400822":[128512], "400843":[128533], "400829":[128519], "400824":[128514], "400834":[128524],
    "400877":[128567], "400132":[127817], "400181":[127866], "401067":[9749,65039], "400186":[129383],
    "400343":[128055], "400116":[127801], "400126":[127811], "400613":[128139], "401236":[10084,65039],
    "400622":[128148], "400637":[128163], "400643":[128169], "400773":[128298], "400102":[127771],
    "401328":[127774], "400420":[128079], "400914":[128588], "400408":[128077], "400414":[128078],
    "401121":[9995], "400396":[128075], "400384":[128073], "401115":[9994], "400402":[128076],
    "400905":[128584], "400906":[128585], "400907":[128586], "400562":[128123], "400932":[128591],
    "400644":[128170], "400611":[128137], "400185":[127873], "400655":[128176], "400325":[128037],
    "400612":[128138], "400198":[127881], "401685":[9889,65039], "400631":[128157], "400768":[128293],
    "400432":[128081]
  }
  const content = s => (s ?? '').replace(/\[em\]e(\d+)\[\/em\]/g, (_, n) => symbols[n] ? String.fromCodePoint(...symbols[n]) : '').replace(/\\n/g, '\n')
  const time = t => String(t ?? '').length < 10 ? null : parseInt(t + '000')
  if (op === 'hotComments') {
    const map = (i, prefix) => onlineComment(prefix + onlineId(i.SeqNo) + '_' + onlineId(i.CmId),
      content(i.Content), i.Nick, i.Avatar, time(i.PubTime), i.PraiseNum, (i.SubComments ?? []).map(c => map(c, 'sub_')), undefined, i)
    return result(p.map(i => map(i, '')))
  }
  return result(p.map(i => {
    const root = onlineId(i.rootcommentid), id = onlineId(i.commentid)
    const replies = (i.middlecommentcontent ?? []).map((c, index) => onlineComment(
      'sub_' + root + '_' + onlineId(c.subcommentid), content(c.subcommentcontent), c.replynick?.slice(1),
      !index ? i.avatarurl : c.avatarurl, c.subcommentid == id ? time(i.time) : null,
      !index ? i.praisenum : c.praisenum, [], undefined, c)).reverse()
    return onlineComment(root + '_' + id, content(i.rootcommentcontent), i.rootcommentnick?.slice(1),
      replies.length ? null : i.avatarurl, root === id ? time(i.time) : null, replies.length ? null : i.praisenum, replies, undefined, i)
  }))
}
"""#
}

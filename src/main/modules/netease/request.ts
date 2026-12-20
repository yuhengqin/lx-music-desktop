import { request } from '@common/utils/request'
import { eapi, eapiDecrypt, weapi } from '@common/utils/wyCrypto'
import type { HeartError, Privilege, Song } from '@common/types/heartMode'

export class RequestError extends Error {
  constructor(readonly reason: HeartError) {
    super(reason)
  }
}

interface Playlist {
  id?: number
  specialType?: number
  creator?: { userId: number }
  trackIds?: Array<{ id: number }>
  tracks?: Song[]
}

export interface ResponseBody {
  code: number
  message?: string
  msg?: string
  unikey?: string
  profile?: { userId: number, nickname: string, avatarUrl?: string } | null
  playlist?: Playlist[] | Playlist
  playlistId?: number | string
  more?: boolean
  data?: Array<{ id: number, recommended?: boolean, alg?: string, songInfo?: Song }>
  songs?: Song[]
  privileges?: Privilege[]
}

export type Cookies = Record<string, string>
const endpoints = {
  create: 'login/qrcode/unikey',
  poll: 'login/qrcode/client/login',
  account: 'nuser/account/get',
  lists: 'user/playlist',
  seed: 'v6/playlist/detail',
  setLike: 'playlist/manipulate/tracks',
  recommend: 'playmode/intelligence/list',
  detail: 'v3/song/detail',
}

export const post = async(op: keyof typeof endpoints, params: Record<string, unknown>, cookies: Cookies, signal: AbortSignal) => {
  const encrypted = ['create', 'poll', 'seed', 'recommend', 'setLike'].includes(op)
  const path = endpoints[op]
  const header = {
    os: 'pc',
    appver: '3.1.17.204416',
    channel: 'netease',
    versioncode: '140',
    osver: 'Microsoft-Windows-10-Professional-build-19045-64bit',
    resolution: '1920x1080',
    buildver: String(Math.floor(Date.now() / 1000)),
    requestId: `${Date.now()}_${Math.floor(Math.random() * 1000).toString().padStart(4, '0')}`,
    __csrf: cookies.__csrf ?? '',
    ...cookies,
  }
  const form = encrypted
    ? eapi('/api/' + path, { ...params, header, e_r: false })
    : weapi({ ...params, csrf_token: header.__csrf, e_r: false })
  const host = encrypted ? 'https://interface.music.163.com/eapi/' : 'https://music.163.com/weapi/'
  const response = await request(host + path, {
    method: 'POST',
    form,
    needRaw: true,
    retryNum: 0,
    maxRedirect: 0,
    timeout: 15000,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    headers: {
      Referer: 'https://music.163.com',
      Cookie: Object.entries(encrypted ? header : cookies).map(([key, value]) => key + '=' + value).join('; '),
    },
  }).catch(() => { throw new RequestError(signal.aborted ? 'cancel' : 'network') })
  signal.throwIfAborted()
  if (response.statusCode === 401) throw new RequestError('login')
  if (response.statusCode !== 200) throw new RequestError('http')
  const raw = Buffer.from(response.raw)
  let body: ResponseBody
  try {
    body = JSON.parse(encrypted && !raw.toString('utf8', 0, 16).trimStart().startsWith('{') ? eapiDecrypt(raw) : raw.toString())
  } catch {
    throw new RequestError('invalid')
  }
  if (typeof body?.code !== 'number') throw new RequestError('invalid')
  if ([301, 302, 401].includes(body.code)) throw new RequestError('login')
  if (op === 'poll' ? ![800, 801, 802, 803].includes(body.code) : body.code !== 200) {
    const invalidPlaylist = (op === 'seed' || op === 'recommend') && [400, 404].includes(body.code) &&
      [body.message, body.msg].some(msg => typeof msg === 'string' && /^(?:不支持该歌单类型|(?:该)?歌单(?:不存在|已被?删除|已失效))[。！!]?$/.test(msg.trim()))
    throw new RequestError(invalidPlaylist ? 'liked' : 'business')
  }
  const setCookie = response.headers['set-cookie']
  return { body, cookies: typeof setCookie === 'string' ? [setCookie] : setCookie ?? [] }
}

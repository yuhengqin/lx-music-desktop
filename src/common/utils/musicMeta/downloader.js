const http = require('http')
const https = require('https')
const getImgSize = require('image-size')
const { httpOverHttp, httpsOverHttp } = require('tunnel')

// 封面只在内存中暂存。按 FLAC 的 24 位块长度上限给图片字段和 MIME 留出空间。
const maxCoverBytes = 0xffffff - 32 - 'image/jpeg'.length

const sendRequest = (url, proxy) => {
  const urlParse = new URL(url)
  const secure = urlParse.protocol === 'https:'
  const httpOptions = {
    method: 'get',
    host: urlParse.hostname,
    port: urlParse.port,
    path: urlParse.pathname + urlParse.search,
    agent: proxy ? (secure ? httpsOverHttp : httpOverHttp)({ proxy }) : undefined,
    signal: AbortSignal.timeout(15_000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.100 Safari/537.36',
    },
  }
  return (secure ? https : http).request(httpOptions)
}

const readCover = async response => {
  if (response.statusCode !== 200 && response.statusCode !== 206) {
    response.destroy()
    return null
  }
  const chunks = []
  let size = 0
  for await (const chunk of response) {
    size += chunk.length
    if (size > maxCoverBytes) return null
    chunks.push(chunk)
  }
  if (!response.complete || !size) return null
  const data = Buffer.concat(chunks, size)
  const { width, height, type } = getImgSize(data)
  if (!['png', 'jpg', 'gif', 'webp'].includes(type)) return null
  return {
    format: type === 'jpg' ? 'image/jpeg' : `image/${type}`,
    data,
    type: 'Cover (front)',
    description: '',
    width,
    height,
    colourDepth: type === 'png' ? 32 : 24,
  }
}

module.exports = async(url, proxy) => {
  if (!url || !/^https?:/.test(url)) return null
  if (url.includes('music.126.net')) url += `${url.includes('?') ? '&' : '?'}param=500y500`
  try {
    return await new Promise((resolve, reject) => {
      sendRequest(url, proxy)
        .once('response', response => resolve(readCover(response)))
        .on('error', reject)
        .end()
    })
  } catch (err) {
    // 封面不可用时仍写入歌曲信息和歌词。
    console.warn('下载或解析封面失败', err.code ?? err.name)
    return null
  }
}

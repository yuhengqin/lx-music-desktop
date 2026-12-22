import needle from 'needle'

export const needleRequest = (method, url, data, options, callback) => {
  try {
    return needle.request(method, url, data, options, callback).request
  } catch (err) {
    // URL 解析等初始化错误会同步抛出，沿用网络错误的异步回调契约。
    queueMicrotask(() => callback(err))
    return null
  }
}

const { URL, urlToHttpOptions } = require('node:url')

// Needle 用 URL 解析重定向，用 parse 读取请求参数及比较主机和端口。
exports.URL = URL
exports.parse = input => {
  const url = new URL(input)
  return { ...urlToHttpOptions(url), host: url.host, port: url.port }
}

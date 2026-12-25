import { httpFetch as request } from '../request'

// 受统一预算管理的读取要在解析平台业务数据前保留 HTTP 错误。
// 无信号的独立查询（如红心匹配）仍由调用方直接处理响应及限流。
export const httpFetch = (url, options) => {
  const task = request(url, options)
  if (!options?.signal) return task
  task.promise = task.promise.then(response => {
    const { statusCode, headers } = response
    if (statusCode === 429 || statusCode >= 500) {
      const retryAfter = headers?.['retry-after'] ?? headers?.['Retry-After']
      throw Object.assign(new Error(`HTTP ${statusCode}`), { statusCode, headers: { 'retry-after': retryAfter } })
    }
    return response
  })
  return task
}

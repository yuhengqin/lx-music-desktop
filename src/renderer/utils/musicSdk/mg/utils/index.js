import { httpFetch } from '../../platformRequest'
import { requestMsg } from '../../../message'

export const createHttpFetch = async(url, options) => {
  if (options?.signal?.aborted) throw new Error(requestMsg.cancelRequest)
  const { body, statusCode } = await httpFetch(url, options).promise
  if (options?.signal?.aborted) throw new Error(requestMsg.cancelRequest)
  if (statusCode !== 200 || (body.code ?? body.returnCode) !== '000000') throw new Error('咪咕请求失败')
  return body.data || body
}

import { requestMsg } from '@renderer/utils/message'

export const checkCancelled = (signal?: AbortSignal, error?: unknown) => {
  if (error instanceof Error && error.message === requestMsg.cancelRequest) throw error
  if (signal?.aborted) throw new Error(requestMsg.cancelRequest)
}

export const waitForRequest = async<T>(request: { promise: Promise<T>, cancelHttp?: () => void }, signal?: AbortSignal): Promise<T> => {
  if (!signal) return request.promise
  let abort: () => void
  return new Promise<T>((resolve, reject) => {
    abort = () => {
      reject(new Error(requestMsg.cancelRequest))
      if (typeof request.cancelHttp === 'function') request.cancelHttp()
    }
    request.promise.then(resolve, reject)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  }).finally(() => { signal.removeEventListener('abort', abort) })
}

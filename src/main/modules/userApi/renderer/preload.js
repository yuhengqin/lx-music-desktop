import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { needleRequest } from '@common/utils/needleRequest'
import { MAX_RESPONSE_BYTES, validateUserApiUrl, normalizeRequestTimeout, isValidUpdateAlertUrl, createResponseSizeGuard } from './requestGuard'
import zlib from 'zlib'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createCipheriv, publicEncrypt, constants, randomBytes, createHash } from 'crypto'
import USER_API_RENDERER_EVENT_NAME from '../rendererEvent/name'
import { httpOverHttp, httpsOverHttp } from 'tunnel'


const sendMessage = (action, data, status, message) => {
  ipcRenderer.send(action, { data, status, message })
}

let isInitedApi = false
const proxy = {
  host: '',
  port: '',
}
let isShowedUpdateAlert = false
const EVENT_NAMES = {
  request: 'request',
  inited: 'inited',
  updateAlert: 'updateAlert',
}
const eventNames = Object.values(EVENT_NAMES)
const events = {
  request: null,
}
const allSources = ['kw', 'kg', 'tx', 'wy', 'mg', 'local']
const supportQualitys = {
  kw: ['128k', '320k', 'flac', 'flac24bit'],
  kg: ['128k', '320k', 'flac', 'flac24bit'],
  tx: ['128k', '320k', 'flac', 'flac24bit'],
  wy: ['128k', '320k', 'flac', 'flac24bit'],
  mg: ['128k', '320k', 'flac', 'flac24bit'],
  local: [],
}
const supportActions = {
  kw: ['musicUrl'],
  kg: ['musicUrl'],
  tx: ['musicUrl'],
  wy: ['musicUrl'],
  mg: ['musicUrl'],
  xm: ['musicUrl'],
  local: ['musicUrl', 'lyric', 'pic'],
}

const httpsRxp = /^https:/
const getRequestAgent = url => {
  return proxy.host ? (httpsRxp.test(url) ? httpsOverHttp : httpOverHttp)({
    proxy: {
      host: proxy.host,
      port: proxy.port,
    },
  }) : undefined
}

const verifyLyricInfo = (info) => {
  if (typeof info != 'object' || typeof info.lyric != 'string') throw new Error('failed')
  if (info.lyric.length > 51200) throw new Error('failed')
  return {
    lyric: info.lyric,
    tlyric: (typeof info.tlyric == 'string' && info.tlyric.length < 5120) ? info.tlyric : null,
    rlyric: (typeof info.rlyric == 'string' && info.rlyric.length < 5120) ? info.rlyric : null,
    lxlyric: (typeof info.lxlyric == 'string' && info.lxlyric.length < 8192) ? info.lxlyric : null,
  }
}

// 取源处理器可以并发、跨 await 调用 lx.request，只中止属于本次处理器的请求。
const requestContext = new AsyncLocalStorage()
const pendingRequests = new Map()
const handleRequest = async(context, { requestKey, data }) => {
  if (!events.request) return sendMessage(USER_API_RENDERER_EVENT_NAME.response, { requestKey }, false, 'Request event is not defined')
  const controller = new AbortController()
  pendingRequests.set(requestKey, controller)
  try {
    const response = await requestContext.run(controller.signal, () =>
      events.request.call(context, { source: data.source, action: data.action, info: data.info }))
    if (controller.signal.aborted) return
    let sendData = {
      requestKey,
    }
    switch (data.action) {
      case 'musicUrl':
        if (typeof response != 'string' || response.length > 2048 || !validateUserApiUrl(response).ok) throw new Error('Invalid response URL')
        sendData.result = {
          source: data.source,
          action: data.action,
          data: {
            type: data.info.type,
            url: response,
          },
        }
        break
      case 'lyric':
        sendData.result = {
          source: data.source,
          action: data.action,
          data: verifyLyricInfo(response),
        }
        break
      case 'pic':
        if (typeof response != 'string' || response.length > 2048 || !validateUserApiUrl(response).ok) throw new Error('Invalid response URL')
        sendData.result = {
          source: data.source,
          action: data.action,
          data: response,
        }
        break
    }
    sendMessage(USER_API_RENDERER_EVENT_NAME.response, sendData, true)
  } catch (err) {
    if (!controller.signal.aborted) sendMessage(USER_API_RENDERER_EVENT_NAME.response, { requestKey }, false, err.message)
  } finally {
    pendingRequests.delete(requestKey)
  }
}

/**
 *
 * @param {*} context
 * @param {*} info {
 *                    openDevTools: false,
 *                    message: 'xxx',
 *                    sources: {
 *                         kw: ['128k', '320k', 'flac', 'flac24bit'],
 *                         kg: ['128k', '320k', 'flac', 'flac24bit'],
 *                         tx: ['128k', '320k', 'flac', 'flac24bit'],
 *                         wy: ['128k', '320k', 'flac', 'flac24bit'],
 *                         mg: ['128k', '320k', 'flac', 'flac24bit'],
 *                     }
 *                 }
 */
const handleInit = (context, info) => {
  if (!info) {
    sendMessage(USER_API_RENDERER_EVENT_NAME.init, null, false, 'Missing required parameter init info')
    // sendMessage(USER_API_RENDERER_EVENT_NAME.init, false, null, typeof info.message === 'string' ? info.message.substring(0, 100) : '')
    return
  }
  if (info.openDevTools === true) {
    sendMessage(USER_API_RENDERER_EVENT_NAME.openDevTools)
  }
  // if (!info.status) {
  //   sendMessage(USER_API_RENDERER_EVENT_NAME.init, null, false, 'Missing required parameter init info')
  //   // sendMessage(USER_API_RENDERER_EVENT_NAME.init, false, null, typeof info.message === 'string' ? info.message.substring(0, 100) : '')
  //   return
  // }
  const sourceInfo = {
    sources: {},
  }
  try {
    for (const source of allSources) {
      const userSource = info.sources[source]
      if (!userSource || userSource.type !== 'music') continue
      const qualitys = supportQualitys[source]
      const actions = supportActions[source]
      sourceInfo.sources[source] = {
        type: 'music',
        actions: actions.filter(a => userSource.actions.includes(a)),
        qualitys: qualitys.filter(q => userSource.qualitys.includes(q)),
      }
    }
  } catch (error) {
    console.log(error)
    sendMessage(USER_API_RENDERER_EVENT_NAME.init, null, false, error.message)
    return
  }
  sendMessage(USER_API_RENDERER_EVENT_NAME.init, sourceInfo, true)

  ipcRenderer.on(USER_API_RENDERER_EVENT_NAME.request, (event, data) => {
    handleRequest(context, data)
  })
  ipcRenderer.on(USER_API_RENDERER_EVENT_NAME.cancelRequest, (event, key) => {
    const controller = pendingRequests.get(key)
    pendingRequests.delete(key)
    controller?.abort()
  })
}

const handleShowUpdateAlert = (data, resolve, reject) => {
  if (!data || typeof data != 'object') return reject(new Error('parameter format error.'))
  if (!data.log || typeof data.log != 'string') return reject(new Error('log is required.'))
  if (data.updateUrl && !isValidUpdateAlertUrl(data.updateUrl)) delete data.updateUrl
  if (data.log.length > 1024) data.log = data.log.substring(0, 1024) + '...'
  sendMessage(USER_API_RENDERER_EVENT_NAME.showUpdateAlert, {
    log: data.log,
    updateUrl: data.updateUrl,
  })
  resolve()
}

const onError = (errorMessage) => {
  if (isInitedApi) return
  isInitedApi = true
  if (errorMessage.length > 1024) errorMessage = errorMessage.substring(0, 1024) + '...'
  sendMessage(USER_API_RENDERER_EVENT_NAME.init, null, false, errorMessage)
}

const initEnv = (userApi) => {
  proxy.host = userApi.proxy.host
  proxy.port = userApi.proxy.port

  contextBridge.exposeInMainWorld('lx', {
    EVENT_NAMES,
    request(url, options, callback) {
      const signal = requestContext.getStore()
      let settled = false
      let request
      const cancel = () => {
        if (settled) return
        failOnce(new Error('Cancel request'))
        if (request && !request.aborted && !request.destroyed) request.abort()
      }
      const failOnce = (err) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', cancel)
        try {
          callback.call(this, err, null, null)
        } catch (cbErr) {
          onError(cbErr.message)
        }
      }
      if (signal?.aborted) {
        queueMicrotask(cancel)
        return () => {}
      }
      const check = validateUserApiUrl(url)
      if (!check.ok) {
        queueMicrotask(() => failOnce(new Error(check.reason)))
        return () => {}
      }

      const { method = 'get', timeout, headers, body, form, formData } = options ?? {}
      const effectiveTimeout = normalizeRequestTimeout(timeout)
      const requestOptions = {
        headers,
        agent: getRequestAgent(check.url.href),
        response_timeout: effectiveTimeout,
        read_timeout: effectiveTimeout,
        follow_max: 0,
      }
      const data = body || form || formData
      if (!body && (form || formData)) requestOptions.json = false

      const sizeGuard = createResponseSizeGuard(MAX_RESPONSE_BYTES)
      request = needleRequest(method, check.url.href, data, requestOptions, (err, resp) => {
        if (settled) return
        if (err) return failOnce(err)
        if (resp?.raw?.length > MAX_RESPONSE_BYTES) return failOnce(new Error('Response body size exceeded limit'))
        settled = true
        signal?.removeEventListener('abort', cancel)
        try {
          const text = resp.raw.toString()
          let result
          try {
            result = JSON.parse(text)
          } catch (parseError) {
            if (!(parseError instanceof SyntaxError)) throw parseError
            result = text
          }
          callback.call(this, err, {
            statusCode: resp.statusCode,
            statusMessage: resp.statusMessage,
            headers: resp.headers,
            bytes: resp.bytes,
            raw: resp.raw,
            body: result,
          }, result)
        } catch (err) {
          onError(err.message)
        }
      })

      if (!settled) signal?.addEventListener('abort', cancel, { once: true })
      if (request && typeof request.on == 'function') {
        const req = request
        const stopOversizedResponse = (error) => {
          // 销毁请求也可能触发回调，先确定超限错误。
          failOnce(error)
          if (typeof req.destroy == 'function') req.destroy(error)
          else req.abort()
        }
        req.on('response', res => {
          if (settled) return
          const resCheck = sizeGuard.checkContentLength(res.headers)
          if (!resCheck.ok) return stopOversizedResponse(resCheck.error)
          res.on('data', chunk => {
            if (settled) return
            const chunkCheck = sizeGuard.addChunk(chunk)
            if (!chunkCheck.ok) stopOversizedResponse(chunkCheck.error)
          })
        })
      }

      return () => {
        signal?.removeEventListener('abort', cancel)
        if (request && !request.aborted && !request.destroyed) request.abort()
        request = null
      }
    },
    send(eventName, data) {
      return new Promise((resolve, reject) => {
        if (!eventNames.includes(eventName)) return reject(new Error('The event is not supported: ' + eventName))
        switch (eventName) {
          case EVENT_NAMES.inited:
            if (isInitedApi) return reject(new Error('Script is inited'))
            isInitedApi = true
            handleInit(this, data)
            resolve()
            break
          case EVENT_NAMES.updateAlert:
            if (isShowedUpdateAlert) return reject(new Error('The update alert can only be called once.'))
            isShowedUpdateAlert = true
            handleShowUpdateAlert(data, resolve, reject)
            break
          default:
            reject(new Error('Unknown event name: ' + eventName))
        }
      })
    },
    on(eventName, handler) {
      if (!eventNames.includes(eventName)) return Promise.reject(new Error('The event is not supported: ' + eventName))
      switch (eventName) {
        case EVENT_NAMES.request:
          events.request = handler
          break
        default: return Promise.reject(new Error('The event is not supported: ' + eventName))
      }
      return Promise.resolve()
    },
    utils: {
      crypto: {
        aesEncrypt(buffer, mode, key, iv) {
          const cipher = createCipheriv(mode, key, iv)
          return Buffer.concat([cipher.update(buffer), cipher.final()])
        },
        rsaEncrypt(buffer, key) {
          buffer = Buffer.concat([Buffer.alloc(128 - buffer.length), buffer])
          return publicEncrypt({ key, padding: constants.RSA_NO_PADDING }, buffer)
        },
        randomBytes(size) {
          return randomBytes(size)
        },
        md5(str) {
          return createHash('md5').update(str).digest('hex')
        },
      },
      buffer: {
        from(...args) {
          return Buffer.from(...args)
        },
        bufToString(buf, format) {
          return Buffer.from(buf, 'binary').toString(format)
        },
      },
      zlib: {
        inflate(buf) {
          return new Promise((resolve, reject) => {
            zlib.inflate(buf, (err, data) => {
              if (err) reject(new Error(err.message))
              else resolve(data)
            })
          })
        },
        deflate(data) {
          return new Promise((resolve, reject) => {
            zlib.deflate(data, (err, buf) => {
              if (err) reject(new Error(err.message))
              else resolve(buf)
            })
          })
        },
      },
    },
    currentScriptInfo: {
      name: userApi.name,
      description: userApi.description,
      version: userApi.version,
      author: userApi.author,
      homepage: userApi.homepage,
      rawScript: userApi.script,
    },
    version: '2.0.0',
    env: 'desktop',
    // removeEvent(eventName, handler) {
    //   if (!eventNames.includes(eventName)) return Promise.reject(new Error('The event is not supported: ' + eventName))
    //   let handlers
    //   switch (eventName) {
    //     case EVENT_NAMES.request:
    //       handlers = events.request
    //       break
    //   }
    //   for (let index = 0; index < handlers.length; index++) {
    //     if (handlers[index] === handler) {
    //       handlers.splice(index, 1)
    //       break
    //     }
    //   }
    // },
    // removeAllEvents() {
    //   for (const handlers of Object.values(events)) {
    //     handlers.splice(0, handlers.length)
    //   }
    // },
  })

  contextBridge.exposeInMainWorld('__lx_init_error_handler__', {
    sendError(errorMessage) {
      onError(errorMessage)
    },
  })

  webFrame.executeJavaScript(`(() => {
window.addEventListener('error', (event) => {
  if (event.isTrusted) globalThis.__lx_init_error_handler__.sendError(event.message.replace(/^Uncaught\\sError:\\s/, ''))
})
window.addEventListener('unhandledrejection', (event) => {
  if (!event.isTrusted) return
  const message = typeof event.reason === 'string' ? event.reason : event.reason?.message ?? String(event.reason)
  globalThis.__lx_init_error_handler__.sendError(message.replace(/^Error:\\s/, ''))
})
})()`)

  webFrame.executeJavaScript(userApi.script).catch(_ => _)
}


ipcRenderer.on(USER_API_RENDERER_EVENT_NAME.initEnv, (event, data) => {
  initEnv(data)
})

ipcRenderer.on(USER_API_RENDERER_EVENT_NAME.proxyUpdate, (event, data) => {
  proxy.host = data.host
  proxy.port = data.port
})

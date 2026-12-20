import { httpGet } from './request'
import pkg from '../../../package.json'

const repository = new URL(pkg.homepage).pathname.slice(1)
const address = [
  `https://raw.githubusercontent.com/${repository}/master/publish/version.json`,
  `https://cdn.jsdelivr.net/gh/${repository}@master/publish/version.json`,
  `https://fastly.jsdelivr.net/gh/${repository}@master/publish/version.json`,
  `https://gcore.jsdelivr.net/gh/${repository}@master/publish/version.json`,
]

const request = async(url, retryNum = 0) => {
  return new Promise((resolve, reject) => {
    httpGet(url, {
      timeout: 10000,
    }, (err, resp, body) => {
      if (err || resp.statusCode != 200) {
        ++retryNum >= 3
          ? reject(err || new Error(resp.statusMessage || resp.statusCode))
          : request(url, retryNum).then(resolve).catch(reject)
      } else resolve(body)
    })
  })
}

export const getVersionInfo = async(index = 0) => {
  try {
    const info = await request(address[index])
    if (typeof info?.version != 'string' || !info.version) throw new Error('Missing release version')
    return info
  } catch (err) {
    if (index + 1 >= address.length) throw err
    return getVersionInfo(index + 1)
  }
}

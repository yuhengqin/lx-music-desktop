// 只为提取的 tx 代码提供所用重载。原生函数只存在于这个闭包内。
(function (makeCore, sha1Hex, encode, decompress) {
  class Bytes extends Uint8Array {
    static from(value, format) {
      if (format === 'hex' && /^(?:[0-9a-f]{2})+$/i.test(value)) {
        return new Bytes(value.match(/../g).map(pair => parseInt(pair, 16)))
      }
      if (!format && Array.isArray(value)) return new Bytes(value)
      throw Error('不支持的字节输入')
    }

    toString(format) {
      const text = encode(Array.from(this), format)
      if (text == null) throw Error('字节编码失败')
      return text
    }
  }

  const hash = {
    createHash(algorithm) {
      if (algorithm !== 'sha1') throw Error('不支持的摘要算法')
      return { update: text => ({ digest(format) {
        if (format !== 'hex') throw Error('不支持的摘要格式')
        return sha1Hex(text)
      } }) }
    },
  }

  async function inflate(bytes) {
    const data = decompress(Array.from(bytes))
    if (data == null) throw Error('解压失败')
    return new Bytes(data)
  }

  const run = makeCore(hash, Bytes, (bytes, options, done) => {
    inflate(bytes).then(result => done(null, result), done)
  }, { Z_SYNC_FLUSH: 2 })
  return (input, finish) => run(input).then(
    result => finish(result, ''),
    error => finish('', String(error))
  )
})

import Foundation
import JavaScriptCore
import Testing
import os
@testable import LXSource
@testable import LXSourceHostRuntime

private func loadVectors() throws -> SourceHostEngine {
    let location = URL(filePath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../Tests/Compatibility/UserAPI/utils-vectors.json").standardizedFileURL
    let vectors = try String(contentsOf: location, encoding: .utf8)
    let engine = SourceHostEngine()
    try #require(engine.load("""
        const vectors = \(vectors)
        const {buffer: b, crypto: c, zlib: z} = lx.utils
        const hex = value => Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('')
        function expand(value) {
          if (value?.hex !== undefined) return Uint8Array.from(value.hex.match(/../g) || [], pair => parseInt(pair, 16))
          if (typeof value?.repeat === 'number') return value.text.repeat(value.repeat)
          return value
        }
        const equal = (a, b) => a instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i])
        """) == .done)
    return engine
}

private func isolated(_ engine: SourceHostEngine, _ body: String) async -> HostResult {
    await withCheckedContinuation { continuation in
        engine.startIsolated(.evaluate(generation: 1, requestId: UUID().uuidString,
            expressionOrAction: "(async () => { \(body) })()", timeout: 10_000)) {
            continuation.resume(returning: $0)
        }
    }
}

@Test("A04 仅暴露旧版 3 组 8 个方法，未暴露 Node、原生回调或请求桥")
func utilsSurface() throws {
    for policy in [SourceGlobalPolicy.minimal, .probe] {
        let engine = SourceHostEngine(policy: policy)
        try #require(engine.load("const {crypto: c, buffer: b, zlib: z} = lx.utils") == .done)
        engine.check("""
            const signature = obj => Object.entries(obj).map(([k,v]) => k + '/' + v.length).join()
            return Object.keys(lx).join() === 'utils' && Object.keys(lx.utils).join() === 'crypto,buffer,zlib'
              && signature(c) === 'aesEncrypt/4,rsaEncrypt/2,randomBytes/1,md5/1'
              && signature(b) === 'from/0,bufToString/2' && signature(z) === 'inflate/1,deflate/1'
              && Object.isFrozen(lx) && Object.isFrozen(lx.utils) && Object.isFrozen(c) && Object.isFrozen(b) && Object.isFrozen(z)
              && !Reflect.set(globalThis, 'lx', {}) && !Reflect.set(lx, 'utils', {})
              && ['Buffer','process','utility','require','URLSession','FileManager'].every(n => !(n in globalThis))
              && (!globalThis.window || window.lx === lx)
            """)
    }
}

@Test("真实 Electron preload 向量逐字节比对，异常按类型和稳定消息比对")
func utilsVectors() async throws {
    let engine = try loadVectors()
    let result = await isolated(engine, """
        const failures = []
        const modes = new Set()
        for (const [i, row] of vectors.cases.entries()) {
          const [group, name] = row.method.split('.')
          const args = row.args.map(expand)
          let asyncResult = false
          try {
            const value = lx.utils[group][name](...args)
            asyncResult = value instanceof Promise
            if ((group === 'zlib') !== asyncResult) failures.push([i, 'Promise'])
            const output = await value
            if (name === 'randomBytes') {
              if (!(output instanceof Uint8Array) || output.byteLength !== row.byteLength)
                failures.push([i, row.method, 'byteLength'])
            } else if (row.error || (row.hex !== undefined
                ? !(output instanceof Uint8Array) || hex(output) !== row.hex
                : output !== row.string)) failures.push([i, row.method, 'output'])
            if (name === 'aesEncrypt') modes.add(args[1].toLowerCase())
          } catch (e) {
            if (group === 'zlib' && !asyncResult) failures.push([i, 'synchronous throw'])
            const exact = group === 'zlib' || name === 'aesEncrypt' || row.message?.startsWith('Unknown encoding')
            if (e.name !== row.error || !e.message || (exact && e.message !== row.message))
              failures.push([i, row.method, e.name, e.message])
          }
        }
        if (modes.size !== 17 || vectors.cases.length < 156 || vectors.streams.length !== 4 ||
            !vectors.cases.some(row => row.method === 'zlib.inflate' && row.message === 'Missing dictionary'))
          failures.push('coverage')
        return failures
        """)
    if case .json(let data) = result {
        #expect(String(decoding: data, as: UTF8.self) == "[]")
    } else { Issue.record("向量执行失败 \(result)") }
}

@Test("二进制视图、偏移、孤立代理、编码别名和非法字符")
func utilsBuffer() throws {
    let engine = try loadVectors()
    engine.check(#"""
        const bytes = new Uint8Array([7,0,255,65,8])
        const view = bytes.subarray(1,4)
        Object.defineProperties(view, {length:{value:0},byteOffset:{value:0},byteLength:{value:0}})
        const copy = b.from(view), region = b.from(bytes.buffer, 1, 3)
        if (b.from(bytes.buffer, 2, -1).length || !equal(b.from(bytes.buffer, 1), [0,255,65,8])) return false
        if (!equal(copy, [0,255,65]) || !equal(region, copy) || c.md5(view) !== c.md5(copy)) return false
        if (c.md5(new DataView(bytes.buffer,1,3)) !== c.md5(copy)) return false
        if (b.bufToString(region, 'hex') !== '00ff41' || hex(b.from(new Uint16Array([256,511]))) !== '00ff') return false
        if (hex(b.from({type:'Buffer',data:[-1,256]})) !== 'ff00' || b.from(new DataView(bytes.buffer)).length) return false
        bytes[1] = 5
        if (copy[0] !== 0 || region[0] !== 5) return false
        for (const enc of ['utf-8','utf8','ucs2','utf-16le']) {
          const s = 'A\0中文\u{20000}'
          if (b.bufToString(b.from(s, enc), enc) !== s) return false
        }
        for (const enc of ['hex','base64','base64url','binary','latin1']) {
          const all = Uint8Array.from({length:256}, (_,i) => i)
          if (!equal(b.from(b.bufToString(all, enc), enc), all)) return false
        }
        return hex(b.from('\ud800')) === 'efbfbd' && b.bufToString([0,216,1],'ucs2') === '\ud800'
          && hex(b.from('ffZ1aa','hex')) === 'ff' && hex(b.from('ab1','hex')) === 'ab'
          && b.bufToString([], 'bogus') === '' && c.md5('\ud800') === c.md5('\ufffd')
        """#)
    for expression in ["b.from(new ArrayBuffer(5), 4, 2)", "b.from(new ArrayBuffer(1), -1)",
                       "c.md5(new ArrayBuffer(1))", "c.md5([0])", "c.md5({})", "c.md5()"] {
        #expect(engine.evaluate(expression) == .failure(.scriptException))
    }
    engine.check("return c.md5('abc') === '900150983cd24fb0d6963f7d28e17f72'")
}

@Test("AES 拒绝被替换的大小写转换函数，原生侧复核转换后长度")
func utilsCipherName() throws {
    let engine = try loadVectors()
    engine.check("""
        const key = '0123456789abcdef'
        const encrypt = mode => c.aesEncrypt('abc', mode, key, key)
        const original = String.prototype.toLowerCase
        let called = false
        String.prototype.toLowerCase = () => { called = true; return '-'.repeat(1024 * 1024) }
        try { encrypt('AES-128-CBC'); return false }
        catch (e) { if (called || e.message !== 'Cipher name conversion modified') return false }
        finally { String.prototype.toLowerCase = original }
        return equal(encrypt('AES-128-CBC'), encrypt('aes-128-cbc'))
        """)
    engine.check("""
        const key = '0123456789abcdef'
        // U+0130 转小写后变成两个 UTF-16 码元，17 个字符通过 JS 初检后超限。
        for (const mode of ['a'.repeat(33), 'İ'.repeat(17)]) {
          try { c.aesEncrypt('abc', mode, key, key); return false }
          catch (e) { if (!(e instanceof RangeError) || e.message !== 'Cipher name exceeds limit: 32') return false }
        }
        return true
        """)
}

@Test("SecRandomCopyBytes 长度、非重复性、小数与上限")
func utilsRandom() throws {
    let engine = try loadVectors()
    engine.check("""
        const max = 1024 * 1024
        for (const n of [0,1,16,64,max]) {
          const value = c.randomBytes(n)
          if (!(value instanceof Uint8Array) || value.length !== n) return false
          if (n === max && new Set(value).size !== 256) return false
        }
        for (const [size, length] of [[1.1,1],[0.9,0],[max-0.1,max-1]]) {
          if (c.randomBytes(size).length !== length) return false
        }
        for (const n of [-1,-0.1,NaN,Infinity,-Infinity,max+0.1,max+1,2**32+1]) {
          try { c.randomBytes(n); return false } catch (e) { if (!(e instanceof RangeError)) return false }
        }
        return !equal(c.randomBytes(64), c.randomBytes(64))
        """)
}

@Test("普通输入、加密输出和伪造长度都受限，异常后下一次调用仍可用")
func utilsBounds() throws {
    let engine = try loadVectors()
    engine.check("""
        const max = 10*1024*1024, wide = new Uint16Array(max / 2 + 1)
        wide[1] = 511
        const copy = b.from(wide.subarray(1))
        if (copy.length !== max / 2 || copy[0] !== 255) return false
        Object.defineProperties(wide, {length:{value:1},byteLength:{value:1}})
        try { b.from(wide); return false } catch (e) { return e instanceof RangeError }
        """)
    engine.check("""
        const max = 10*1024*1024, huge = new Uint8Array(max + 1)
        Object.defineProperties(huge, {length:{value:1},byteLength:{value:1}})
        for (const fn of [() => b.from(huge), () => b.bufToString(huge), () => c.md5(huge),
          () => b.from({length:2**33}), () => b.from('x'.repeat(max+1)), () => b.from('中'.repeat(max/3+1)),
          () => c.aesEncrypt(huge.subarray(0,max),'aes-128-ecb',new Uint8Array(16),null)]) {
          try { fn(); return false } catch (e) { if (!(e instanceof RangeError)) return false }
        }
        return b.from(huge.buffer,1,max).length === max && b.from('ok')[0] === 111
        """)
}

@Test("zlib Promise 解压旧流、往返压缩、截取调用时的视图，拒绝损坏流")
func utilsStreams() async throws {
    let engine = try loadVectors()
    let result = await isolated(engine, """
        for (const row of vectors.streams) {
          const value = expand(row.input)
          const expected = typeof value === 'string' ? new TextEncoder().encode(value) : value
          const old = Uint8Array.from(atob(row.compressed), ch => ch.charCodeAt(0))
          const compressed = z.deflate(value)
          if (!(compressed instanceof Promise) || !equal(await z.inflate(old), expected)) return false
          const stream = await compressed
          if (!(stream instanceof Uint8Array) || stream[0] !== 0x78 || !equal(await z.inflate(stream), expected)) return false
        }
        const data = new Uint8Array([9,1,2,3,9])
        const pending = z.deflate(data.subarray(1,4))
        data.fill(0)
        if (!equal(await z.inflate(await pending), [1,2,3])) return false
        for (const fn of [z.inflate,z.deflate]) {
          const p = fn(123)
          if (!(p instanceof Promise)) return false
          try { await p; return false } catch (e) { if (!(e instanceof TypeError)) return false }
        }
        return true
        """)
    #expect(result == .json(Data("true".utf8)))
}

@Test("10 MiB 解压成功，多一个字节拒绝，超限后仍能继续解压")
func utilsBomb() async throws {
    let engine = try loadVectors()
    let result = await isolated(engine, """
        const max = 10 * 1024 * 1024
        const compressed = await z.deflate(new Uint8Array(max))
        const zeros = await z.inflate(compressed)
        if (zeros.length !== max || zeros.some(v => v !== 0)) return false
        const bomb = b.from(vectors.bomb, 'base64')
        if (bomb.length > 11000) return false
        try { await z.inflate(bomb); return false }
        catch (e) { if (e.name !== 'Error' || !e.message.includes('10 MiB')) return false }
        try { await z.deflate(new Uint8Array(max+1)); return false }
        catch (e) { if (e.name !== 'RangeError') return false }
        return b.bufToString(await z.inflate(await z.deflate('ok'))) === 'ok'
        """)
    #expect(result == .json(Data("true".utf8)))
}

private final class UtilityContext {
    weak var context: JSContext?
    var thread: Thread?
}

@Test("4 个独立 VM 交错压缩、摘要、加密与异常，卸载后上下文和执行线程均释放")
func utilsConcurrentRelease() async throws {
    let engine = SourceHostEngine()
    try #require(engine.load("""
        const {buffer: b, crypto: c, zlib: z} = lx.utils
        let localCount = 0
        async function run(label) {
          const count = ++localCount
          while (!ready()) await new Promise(resolve => setTimeout(resolve, 3))
          const bytes = b.from(label)
          const packed = await z.deflate(bytes)
          const unpacked = await z.inflate(packed)
          const key = c.randomBytes(16)
          const encrypt = data => b.bufToString(c.aesEncrypt(data, 'aes-128-cbc', key, key), 'hex')
          if (encrypt(bytes) !== encrypt(unpacked) || c.md5(label) !== c.md5(unpacked)) throw new Error()
          try { await z.inflate(bytes); throw 1 } catch (e) { if (!(e instanceof Error)) throw e }
          return b.bufToString(unpacked) + count
        }
        """) == .done)
    let released = OSAllocatedUnfairLock(initialState: false)
    let results = OSAllocatedUnfairLock(initialState: [String: [HostResult]]())
    var observations = [UtilityContext]()
    for label in ["A", "B", "C", "D", "pending"] {
        let observation = UtilityContext()
        observations.append(observation)
        let command = HostCommand.evaluate(generation: 1, requestId: label,
            expressionOrAction: label == "pending" ? "z.inflate(b.from('x')).catch(() => new Promise(()=>{}))" : "run('\(label)')",
            timeout: 10_000)
        await engine.startIsolated(command) { context, _ in
            observation.context = context
            observation.thread = Thread.current
            let ready: @convention(block) () -> Bool = { released.withLock { $0 } }
            context.setObject(ready, forKeyedSubscript: "ready" as NSString)
        } completion: { result in
            results.withLock { $0[label, default: []].append(result) }
        }?.waitForInitialEvaluation()
    }
    #expect(Set(observations.compactMap { $0.thread.map(ObjectIdentifier.init) }).count == 5)
    released.withLock { $0 = true }
    let deadline = ContinuousClock.now + .seconds(5)
    while results.withLock({ $0.count }) < 4 && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(5))
    }
    engine.check("return localCount === 0")
    #expect(engine.perform(.unloadScript(generation: 1)) == .done)
    while (results.withLock({ $0.count }) < 5 || observations.contains { $0.thread?.isFinished != true || $0.context != nil })
            && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(5))
    }
    let final = results.withLock { $0 }
    for label in ["A", "B", "C", "D"] {
        #expect(final[label] == [.json(Data("\"\(label)1\"".utf8))])
    }
    #expect(final["pending"] == [.failure(.superseded)])
    #expect(observations.allSatisfy { $0.context == nil && $0.thread?.isFinished == true })
    #expect(engine.timerStatistics.active == 0)
}

@Test("zlib 排队快照有总量限制，清理脚本定时器不会丢失 Promise")
func utilsQueue() async throws {
    let engine = SourceHostEngine()
    try #require(engine.load("const z = lx.utils.zlib") == .done)
    let result = await isolated(engine, """
        const data = new Uint8Array(10 * 1024 * 1024)
        const first = z.deflate(data), second = z.deflate(data)
        clearTimeout(1)
        clearInterval(2)
        try { await z.deflate('x'); return false }
        catch (e) { if (!(e instanceof RangeError) || !e.message.includes('queue')) return false }
        const outputs = await Promise.all([first,second])
        return outputs.every(out => out.length > 0) && (await z.deflate('x')).length > 0
        """)
    #expect(result == .json(Data("true".utf8)))
}

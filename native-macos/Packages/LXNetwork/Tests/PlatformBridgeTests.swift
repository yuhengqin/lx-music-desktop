import Foundation
import LXDomain
import Testing
import zlib
@testable import LXNetwork
#if canImport(LXPlatformJS)
@testable import LXPlatformJS
#endif

@Test("QRC 两套夹具的解密块、XML、逐字和三种歌词逐字节相同")
func qrcBytes() async throws {
    let f = try PlatformFixtures()
    let cipher = try f.string("input.tx.hex")
    #expect(try cipher == f.string("a08.input.3.hex"))
    let request = try PlatformBridgeInvocation(platform: .tx, operation: "decodeQrc",
                                               payload: jsonData(["lyric": cipher, "includeBytes": true]))
    #expect(try JSONDecoder().decode(PlatformBridgeInvocation.self, from: JSONEncoder().encode(request)) == request)
    let bytes = try await f.engine.invoke(request)
    let result = try LegacyJSON(bytes)
    let packed = try unhex(result.require("packed"))
    let xml = try Data(result.require("xml").utf8)
    #expect(packed.count == 248)
    #expect(xml.count == 289)
    for path in ["a08.output.3", "output.tx"] {
        #expect(try packed == unhex(f.string(path + ".packed")))
        #expect(try xml == Data(f.string(path + ".xml").utf8))
        #expect(try JSONDecoder().decode(PlatformLyric.self, from: bytes) == f.lyric(path))
    }
    #expect(try PlatformPrimitives.zlibInflate(packed, syncFlush: false) == xml)
    #expect(throws: PlatformError.self) { try PlatformPrimitives.zlibInflate(packed.prefix(240), syncFlush: false) }
    #expect(try PlatformPrimitives.zlibInflate(packed.prefix(240), syncFlush: true) == xml)
    let truncated = try PlatformBridgeInvocation(platform: .tx, operation: "decodeQrc",
        payload: jsonData(["lyric": f.string("input.tx.truncated"), "includeBytes": true]))
    let recovered = try await LegacyJSON(f.engine.invoke(truncated))
    #expect(try Data(recovered.require("xml").utf8) == xml)
    let partial = String(cipher.prefix(241 * 2))
    let uneven = try PlatformBridgeInvocation(platform: .tx, operation: "decodeQrc",
        payload: jsonData(["lyric": partial, "includeBytes": true]))
    let restored = try await LegacyJSON(f.engine.invoke(uneven))
    #expect(try unhex(restored.require("packed")) == packed.prefix(240) + unhex(partial).suffix(1))
    #expect(try Data(restored.require("xml").utf8) == xml)
}

@Test("QQ 可选歌词的奇数长度、非法十六进制和解压失败只影响损坏的那一份")
func qrcOptionalLyrics() async throws {
    let f = try PlatformFixtures()
    let track = PlatformTrack(source: .tx, songmid: "S01", songId: "71001")
    let main = try f.string("input.tx.hex")
    let trans = try f.string("input.tx.trans")
    let roma = try f.string("input.tx.roma")
    for bad in ["a", "zz", "0000000000000000"] {
        for field in ["trans", "roma"] {
            var data = ["lyric": main, "trans": trans, "roma": roma]
            data[field] = bad
            var expected = try f.lyric("output.tx.combined")
            if field == "trans" { expected.tlyric = "" } else { expected.rlyric = "" }
            let response = try jsonData(["code": 0, "req": ["code": 0, "data": data]])
            let (service, _) = f.service([.init(body: response)])
            #expect(try await service.getLyric(track) == expected)
        }
    }
}

@Test("JSC 入队后立即取消，无须等待队列放行，取消后下一次调用正常")
func queuedJSCancellation() async throws {
    let f = try PlatformFixtures()
    let target = DispatchQueue(label: "lx.platform.test")
    let gate = DispatchSemaphore(value: 0)
    target.async {
        if gate.wait(timeout: .now() + 3) == .timedOut { Issue.record("排队取消未及时恢复调用方") }
    }
    let (events, signal) = AsyncStream<Void>.makeStream()
    defer { signal.finish() }
    let engine = PlatformJSEngine(byteLimit: 1024, target: target) { signal.yield(()) }
    let invocation = try PlatformBridgeInvocation(platform: .tx, operation: "zzcSign", payload: f.node("a08.input.4.text").bytes)
    let task = Task { try await engine.invoke(invocation) }
    var iterator = events.makeAsyncIterator()
    _ = await iterator.next()
    task.cancel()
    await #expect(throws: CancellationError.self) { try await task.value }
    gate.signal()
    let output = try await engine.invoke(invocation)
    #expect(try JSONDecoder().decode(String.self, from: output) == f.string("a08.output.4"))
}

@Test("仅用测试上下文分别还原两处标准 S 盒均不能复现解密块", arguments: ["sbox[1][23] = 14", "sbox[3][53] = 1"])
func qrcChangedBox(_ change: String) throws {
    let f = try PlatformFixtures()
    // 测试版本直接在解压前返回十六进制，不给生产桥增加修改协议表的能力。
    let source = PlatformScripts.source(for: .tx)
        .replacingOccurrences(of: "const key_rnd_shift", with: "\(change)\nconst key_rnd_shift")
        .replacingOccurrences(of: "const xml = inflate(packed, 'sync')", with: "return packed")
        .replacingOccurrences(of: "const main = unpack(p.lyric)", with: "return unpack(p.lyric)")
    let context = try PlatformJSEngine.makeContext()
    let run = try #require(context.evaluateScript(source))
    let data = try jsonData(["lyric": f.string("input.tx.hex")])
    let value = try #require(run.call(withArguments: [NSNull(), "decodeQrc", jsonString(data)])?.toString())
    #expect(context.exception == nil)
    let bytes = try unhex(value)
    #expect(bytes.count == 248)
    #expect(try bytes != unhex(f.string("a08.output.3.packed")))
}

@Test("网易四种加密接口按旧端的键序、UTF-8 和 RSA 无填充向量逐字节核对")
func wyCrypto() async throws {
    let f = try PlatformFixtures()
    let wy = WYPlatformAdapter(transport: FixedPlatformHTTP(), bridge: f.engine)
    let data = try f.node("input.wy.data")
    let weapi = try await wy.weapi(data, secretKey: f.string("input.wy.key"))
    let rsa = try unhex(#require(weapi["encSecKey"]))
    #expect(rsa.count == 128)
    #expect(try rsa == unhex(f.string("output.wy.weapi.encSecKey")))
    #expect(try weapi["params"] == f.string("output.wy.weapi.params"))
    let eapi = try await wy.eapi(f.string("input.wy.url"), data: data)
    let cipher = try #require(eapi["params"])
    #expect(try cipher == f.string("output.wy.eapi.params"))
    #expect(try await wy.eapiDecrypt(cipher) == f.string("output.wy.decrypted"))
    #expect(try await wy.linuxapi(data)["eparams"] == f.string("output.wy.linuxapi.eparams"))
    let random = try await wy.weapi(data)
    #expect(try await wy.weapi(data) != random)
    await #expect(throws: PlatformError.self) { try await wy.weapi(data, secretKey: "短") }
    for bad in ["f", "xz", "ff-1", "00"] {
        await #expect(throws: PlatformError.self) { try await wy.eapiDecrypt(bad) }
    }
}

@Test("酷我 AES 往返、酷狗两种签名和厂商 H5 分支、咪咕时间签名和 MRC 明文")
func platformSignatures() async throws {
    let f = try PlatformFixtures()
    let http = FixedPlatformHTTP()
    let kw = KWPlatformAdapter(transport: http, bridge: f.engine)
    let wbd = try await kw.wbdEncode(f.node("input.kw.data"), time: 1700000000123)
    #expect(try wbd == f.string("output.kw.wbd"))
    let decoded = try await kw.wbdDecode(String(wbd.split(separator: "&")[0].dropFirst(5)))
    #expect(try decoded.require("name") == f.string("output.kw.decoded.name"))
    #expect(try decoded.require("z") == "2")
    let kg = KGPlatformAdapter(transport: http, bridge: f.engine)
    for mode in ["android", "web"] {
        let signature = try await kg.signatureParams(f.string("input.kg.params"), platform: mode, body: f.string("input.kg.body"))
        #expect(try signature == f.string("output.kg." + mode))
    }
    #expect(try await kg.infSign(f.node("input.kg.inf")) == f.string("output.kg.infSign"))
    let tx = TXPlatformAdapter(transport: http, bridge: f.engine)
    for index in [0, 4, 5] {
        #expect(try await tx.zzcSign(f.string("a08.input.\(index).text")) == f.string("a08.output.\(index)"))
    }
    let mg = MGPlatformAdapter(transport: http, bridge: f.engine)
    let signature = try await mg.createSignature(time: f.string("input.mg.time"), query: f.string("input.mg.query"))
    #expect(try signature["sign"] == f.string("output.mg.sign.sign"))
    #expect(try signature["deviceId"] == f.string("output.mg.sign.deviceId"))
    let request = try PlatformBridgeInvocation(platform: .mg, operation: "decodeMrc", payload: f.node("input.mg.mrc").bytes)
    let result = try await LegacyJSON(f.engine.invoke(request))
    #expect(try result.require("plain") == f.string("output.mg.plain"))
    #expect(await http.requests.isEmpty)
}

@Test("平台上下文不暴露用户脚本、网络、文件、密码学闭包或 WebAssembly")
func platformIsolation() throws {
    let context = try PlatformJSEngine.makeContext()
    let check = context.evaluateScript("""
        (() => {
          const before = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly')
          try { globalThis.WebAssembly = 1 } catch {}
          try { Object.defineProperty(globalThis, 'WebAssembly', { value: {} }) } catch {}
          return !before.configurable && !before.writable && typeof WebAssembly === 'undefined' &&
            typeof lx === 'undefined' && typeof fetch === 'undefined' && typeof XMLHttpRequest === 'undefined' &&
            typeof require === 'undefined' && typeof process === 'undefined' && typeof primitive === 'undefined' &&
            typeof document === 'undefined' && typeof Buffer === 'undefined'
        })()
        """)
    #expect(check?.toBool() == true)
    #expect(context.exception == nil)
}

@Test("宿主异常、损坏密文、输入和输出超限后仍可调用，并发操作无共享状态")
func platformBridgeRecovery() async throws {
    let f = try PlatformFixtures()
    for hex in ["f", "非十六进制", "0022", "0000000000000000", String(repeating: "ff", count: 248)] {
        let bad = try PlatformBridgeInvocation(platform: .tx, operation: "decodeQrc", payload: jsonData(["lyric": hex]))
        await #expect(throws: PlatformError.self) { try await f.engine.invoke(bad) }
    }
    let unknown = PlatformBridgeInvocation(platform: .kw, operation: "eval", payload: Data("{}".utf8))
    await #expect(throws: PlatformError.bridgeFailed("未知平台操作")) { try await f.engine.invoke(unknown) }
    let small = PlatformJSEngine(byteLimit: 8)
    for text in ["a", "123456789"] {
        let input = try PlatformBridgeInvocation(platform: .tx, operation: "zzcSign", payload: jsonData(text))
        await #expect(throws: PlatformError.responseTooLarge) { try await small.invoke(input) }
    }
    try await withThrowingTaskGroup(of: Void.self) { group in
        for i in 0..<24 {
            group.addTask {
                let index = [0, 4, 5][i % 3]
                let tx = TXPlatformAdapter(transport: FixedPlatformHTTP(), bridge: f.engine)
                let value = try await tx.zzcSign(f.string("a08.input.\(index).text"))
                #expect(try value == f.string("a08.output.\(index)"))
            }
        }
        try await group.waitForAll()
    }
}

@Test("解压过程中执行 4 MiB 上限，拒绝压缩炸弹")
func platformInflateLimit() async throws {
    let data = [UInt8](repeating: 65, count: 4 * 1024 * 1024 + 1)
    var size = compressBound(uLong(data.count))
    var output = [UInt8](repeating: 0, count: Int(size))
    let status = compress2(&output, &size, data, uLong(data.count), Z_BEST_SPEED)
    try #require(status == Z_OK)
    let compressed = Data(output.prefix(Int(size)))
    for mode in [true, false] {
        #expect(throws: PlatformError.responseTooLarge) { try PlatformPrimitives.zlibInflate(compressed, syncFlush: mode) }
    }
    let raw = Data("tp=content\r\n\r\n".utf8) + compressed
    let invocation = try PlatformBridgeInvocation(platform: .kw, operation: "decodeLyric",
                                                  payload: jsonData(["raw": raw.base64EncodedString(), "lyricx": false]))
    await #expect(throws: PlatformError.responseTooLarge) { try await PlatformJSEngine().invoke(invocation) }
}

@Test("平台实现和脚本引擎按目录隔离，主网络源码不引用引擎")
func platformLinkBoundary() throws {
    let packageRoot = PlatformFixtures.sources.deletingLastPathComponent()
    let targets = [packageRoot.appendingPathComponent("Sources"), packageRoot.appendingPathComponent("PlatformJS")]
    var imports = [String]()
    for root in targets {
        let files = try #require(FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil))
        for case let file as URL in files where file.pathExtension == "swift" {
            let source = try String(contentsOf: file, encoding: .utf8)
            if source.contains("import JavaScriptCore") { imports.append(file.deletingLastPathComponent().lastPathComponent) }
            if !file.path.contains("/PlatformJS/") { #expect(!source.contains("PlatformJSEngine")) }
        }
    }
    #expect(!imports.isEmpty && imports.allSatisfy { $0 == "PlatformJS" })
}

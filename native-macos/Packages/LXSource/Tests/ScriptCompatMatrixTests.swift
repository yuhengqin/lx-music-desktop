import Foundation
import JavaScriptCore
import LXDomain
import Testing
import os
@testable import LXNetwork
@_spi(HostCheck) @testable import LXSource
@testable import LXSourceHostRuntime

private let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
private let report = package.appendingPathComponent("Tests/Compatibility/UserAPI/script-compat-matrix")
private let online: [MusicSource] = [.kw, .kg, .tx, .wy, .mg]
private let media = "https://media.example.invalid/"

private func fixture<T: Decodable>(_ name: String) throws -> T {
    let url = package.appendingPathComponent("Tests/Fixtures/\(name).json")
    return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
}

private struct Scenario: Decodable {
    let id, expect: String
    let body, initialization: String?
    enum CodingKeys: String, CodingKey { case id, expect, body, initialization = "init" }

    // 与 generate_fixtures.mjs 相同的顺序和换行。导入后、启用前核对 manifest.json。
    func source() throws -> String {
        let entries = online.map {
            #""\#($0.rawValue)":{"type":"music","actions":["musicUrl"],"qualitys":["128k"]}"#
        } + [#""local":{"type":"music","actions":["musicUrl","lyric","pic"],"qualitys":[]}"#]
        let code = try initialization ?? """
        lx.on('request', async ({ action, info }) => {
          \(try #require(body))
        })
        lx.send('inited', {"sources":{\(entries.joined(separator: ","))}})
        """
        return "/**\n * @name LX 合成测试 \(id)\n * @version 1\n */\n\(code)\n"
    }
}

private struct Routes: Decodable {
    struct Route: Decodable {
        let status: Int
        let text, location: String?
        let bytes, chunkBytes, cutAfter, delayMs: Int?
    }
    let routes: [String: Route]
}

private enum Status: String, Codable, CaseIterable { case pass, diff, unavailable, unmeasured }

private struct Row: Codable, Equatable {
    let id, script, platform, release, action, quality, networkScenario: String
    let status: Status
    let expected, actual, evidence, notes: String

    init(_ script: String, _ scenario: String, _ expected: String, _ actual: String,
         _ status: Status = .pass, platform: MusicSource? = .kw, album: String = "A",
         action: String = "musicUrl", quality: Quality = .k128, notes: String = "",
         evidence: String = #function) {
        self.script = script
        self.platform = platform?.rawValue ?? "-"
        self.release = platform == .local ? "/sample.flac" : platform == nil ? "-" : album
        self.action = action
        self.quality = platform == nil || platform == .local ? "-" : quality.rawValue
        networkScenario = scenario
        self.expected = expected
        self.actual = actual
        self.status = status
        self.notes = notes
        self.evidence = evidence
        id = [script, self.platform, self.release, action, self.quality, scenario].joined(separator: ":")
        if status == .pass { #expect(expected == actual, "\(id)") }
        else { #expect(expected != actual, "\(id)") }
    }
}

private func verify(_ rows: [Row], test: String = #function) throws {
    try #require(!rows.isEmpty && rows.allSatisfy { $0.evidence == test })
    let snapshot = try JSONDecoder().decode([Row].self, from: Data(contentsOf: report.appendingPathExtension("json")))
    let reference = snapshot.filter { $0.evidence == test }
    try #require(reference.count == rows.count)
    #expect(rows == reference)
}

// 替换 XPC 传输，保留正向会话与反向 HTTP 的真实授权、撤权及请求身份。
private struct Reverse: ScriptRequestExecutor {
    let broker: HTTPBroker
    let generation: UInt64
    let owner: String?

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        do {
            let identity = HTTPIdentity(instanceId: "A07", generation: generation, requestId: owner, transferId: UUID())
            let key = try PropertyListEncoder().encode(identity)
            broker.transfer(try PropertyListEncoder().encode(request), identity: key) { data in
                do {
                    switch try PropertyListDecoder().decode(HTTPReply.self, from: data) {
                    case .response(let response): completion(.success(response))
                    case .failure(let error): completion(.failure(error))
                    }
                } catch { Issue.record(error); completion(.failure(.network)) }
            }
            return { broker.cancelTransfer(key) }
        } catch {
            Issue.record(error)
            completion(.failure(.network))
            return {}
        }
    }
}

private final class Connection: HostConnection {
    let broker: HTTPBroker
    let engine: SourceHostEngine

    init(_ executor: any ScriptRequestExecutor) {
        let broker = HTTPBroker(executor)
        self.broker = broker
        engine = SourceHostEngine { Reverse(broker: broker, generation: $0, owner: $1) }
    }

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        HostProcess(pid: pid, startTime: startTime)
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        let command = request.command
        broker.prepare(request)
        let finish: @Sendable (HostResult) -> Void = { [broker] result in
            broker.revoke(request)
            reply(.success(HostReply(generation: command.generation, requestId: command.requestId,
                                     instanceId: "A07", result: result)))
        }
        switch request.mode {
        case .regular: finish(command == .ping ? .pid(1234, startTime: 1) : engine.perform(command))
        case .isolated: engine.startIsolated(command, completion: finish)
        case .cancel:
            engine.cancelIsolated(generation: command.generation!, requestId: command.requestId!) { finish(.done) }
        }
    }

    func revokeHTTP() { broker.invalidate() }
    func invalidate() -> HostCleanup? { broker.invalidate(); return nil }
}

private final class Held: ScriptRequestExecutor {
    struct Entry: Sendable {
        let url: String
        let reply: ScriptHTTPCompletion
        var cancellations = 0

        func respond(_ text: String) {
            reply(.success(ScriptHTTPResponse(statusCode: 200, statusMessage: "OK", headers: [:], raw: Data(text.utf8))))
        }

        func fail(_ error: ScriptHTTPError) {
            reply(.failure(error))
        }
    }
    private let state = OSAllocatedUnfairLock(initialState: [Entry]())
    var entries: [Entry] { state.withLock { $0 } }

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        let index = state.withLock {
            $0.append(Entry(url: request.url, reply: completion))
            return $0.count - 1
        }
        return { [state] in state.withLock { $0[index].cancellations += 1 } }
    }
}

private func waitFor(_ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(2)) }
    try #require(condition())
}

private struct Rig: Sendable {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("ScriptCompat-\(UUID())")
    let manager: SourceManager

    init(_ executor: any ScriptRequestExecutor, timeout: Int = SourceManager.requestTimeoutMs) throws {
        let host = SourceHostSession { _ in Connection(executor) }
        manager = try SourceManager(storage: SourceStorage(directory: root), host: host,
                                    download: SourceDownload(executor: executor), timeout: timeout)
    }

    func clean() {
        do { try FileManager.default.removeItem(at: root) } catch { Issue.record(error) }
    }

    func input(_ source: String) throws -> SourceImport {
        let file = root.appendingPathComponent("sample.js")
        try Data(source.utf8).write(to: file)
        return .local(file)
    }

    @discardableResult
    func start(_ source: String) async throws -> SourceScript {
        let item = try await manager.importScript(input(source))
        try await manager.enable(id: item.id)
        return item
    }

    func request(_ platform: MusicSource = .kw, _ action: SourceAction = .musicUrl, album: String = "A",
                 quality: Quality = .k128, song: String = "6") async throws -> SourceResult {
        let source = platform.rawValue
        let hashes = ["128k", "320k", "flac", "flac24bit"].map { #""\#($0)":{"hash":"\#($0)-hash"}"# }
        let extra = platform == .local ? #""filePath":"/sample.flac","ext":"flac""# :
            #""albumId":"\#(album)","_qualitys":{\#(hashes.joined(separator: ","))}"#
        let music = try LegacyJSON(Data("""
        {"source":"\(source)","id":"\(source)_\(song)","name":"合成","singer":"测试","interval":null,
         "meta":{"songId":"\(song)",\(extra)}}
        """.utf8))
        return try await manager.request(musicInfo: music, action: action, quality: platform == .local ? nil : quality,
                                         accountScope: "A07")
    }
}

private func script(_ body: String, before: String = "", after: String = "") -> String {
    """
    /**
     * @name A07
     * @version 1
     */
    const sources = {local:{type:'music',actions:['musicUrl','lyric','pic'],qualitys:[]}}
    for (const key of ['kw','kg','tx','wy','mg'])
      sources[key] = {type:'music',actions:['musicUrl'],qualitys:['128k','320k','flac','flac24bit','192k','ape','wav']}
    lx.on('request', async ({source,action,info}) => {
      \(body)
    })
    \(before)
    lx.send('inited', {sources})
    \(after)
    """
}

private func describe(_ result: SourceResult) -> String {
    switch result.outcome {
    case .musicUrl(let url), .pic(let url): url
    case .lyric(let lyric, _, _, _): lyric
    case .cancelled: "cancelled"
    case .failure(let code): code.rawValue
    }
}


@Suite(.serialized)
struct ScriptCompatMatrixTests {
    @Test("脚本矩阵使用独立系统临时目录，清理一个实例不影响另一个实例")
    func isolatedWorkspaces() throws {
        let first = try Rig(Held())
        defer { first.clean() }
        #expect(first.root.deletingLastPathComponent().standardizedFileURL.path ==
                FileManager.default.temporaryDirectory.standardizedFileURL.path)
        _ = try first.input("first")
        let removed: URL
        do {
            let second = try Rig(Held())
            defer { second.clean() }
            #expect(first.root != second.root)
            _ = try second.input("second")
            removed = second.root
        }
        #expect(!FileManager.default.fileExists(atPath: removed.path))
        #expect(try String(contentsOf: first.root.appendingPathComponent("sample.js"), encoding: .utf8) == "first")
    }

    @Test("逐份校验 P0-03 脚本原文、声明和取源终态")
    func fixedReplay() async throws {
        struct Manifest: Decodable { let sha256: [String: String] }
        let manifest: Manifest = try fixture("manifest")
        let cases: [Scenario] = try fixture("script-scenarios")
        try #require(cases.count == 11)
        let held = Held()
        let rig = try Rig(held)
        defer { rig.clean() }
        let manager = rig.manager
        var rows = [Row]()
        for sample in cases {
            let item = try await manager.importScript(rig.input(sample.source()))
            let id = sample.id
            try #require(item.scriptRevision == manifest.sha256["scripts/\(id).js"], "\(id)")
            if sample.expect == "initError" {
                await #expect(throws: SourceHostError.scriptException) { try await manager.enable(id: item.id) }
                #expect(await manager.capabilities.isEmpty)
                await #expect(throws: SourceHostError.hostUnavailable) { try await rig.request() }
                rows.append(Row(id, "初始化抛错", "scriptException", "scriptException", platform: nil, action: "inited"))
                continue
            }
            try await manager.enable(id: item.id)
            let caps = await manager.capabilities
            try #require(caps.count == 6)
            for key in online {
                #expect(caps[key]?.actions == [.musicUrl])
                #expect(caps[key]?.qualities == [.k128])
            }
            #expect(caps[.local]?.actions == [.musicUrl, .lyric, .pic])
            #expect(caps[.local]?.qualities == [])
            let count = held.entries.count
            switch sample.expect {
            case "success":
                for key in online + [.local] {
                    rows.append(Row(id, "固定返回", media + "media.wav?id=6",
                                    describe(try await rig.request(key)), platform: key))
                }
                rows.append(Row(id, "固定返回", "[00:00.00]合成测试", describe(try await rig.request(.local, .lyric)),
                                platform: .local, action: "lyric"))
                rows.append(Row(id, "固定返回", media + "cover.png", describe(try await rig.request(.local, .pic)),
                                platform: .local, action: "pic"))
                for q in [Quality.k320, .flac, .flac24bit] {
                    rows.append(Row(id, "未声明", "unsupportedQuality", describe(try await rig.request(quality: q)), quality: q))
                }
                #expect(SourceAction(rawValue: "unknown") == nil)
                await #expect(throws: ContractError.invalidField("action")) { try await rig.request(.kw, .pic) }
            case "timeout":
                #expect(SourceManager.requestTimeoutMs == 20_000)
                let start = ContinuousClock.now
                let result = try await rig.request()
                #expect(start.duration(to: .now) >= .seconds(20))
                rows.append(Row(id, "等待 21000 ms", "timeout", describe(result), notes: "默认取源期限 20000 ms"))
            case "invalidUrl", "invalidType":
                rows.append(Row(id, sample.expect, "invalidResponse", describe(try await rig.request())))
            case "cancelPreload":
                let routes: Routes = try fixture("http-scenarios")
                let preload = Task { try await rig.request(song: "preload") }
                let play = Task { try await rig.request(song: "play") }
                try await waitFor { held.entries.count == 2 }
                preload.cancel()
                preload.cancel()
                try await waitFor { held.entries.contains { $0.cancellations == 1 } }
                for entry in held.entries {
                    let path = try #require(URL(string: entry.url)?.path)
                    #expect(entry.url == "http://source.example.invalid" + path)
                    #expect(entry.cancellations == (path == "/source/preload" ? 1 : 0))
                    entry.respond(try #require(routes.routes[path]?.text))
                    entry.respond(media + "late")
                }
                rows.append(Row(id, "/source/preload", "cancelled", describe(try await preload.value)))
                rows.append(Row(id, "/source/play", media + "media.wav?id=play", describe(try await play.value)))
                continue
            case "probeOnly":
                let result = describe(try await rig.request())
                #expect(result == media + "media.wav?w=0&d=0")
                rows.append(Row(id, "存在性", media + "media.wav?w=1&d=1", result, .diff,
                                notes: "与无浏览器对象的 P0-03 一致，与 Electron 分支不同"))
            case "requiresDOM", "blocked":
                let result = describe(try await rig.request())
                #expect(result == "scriptException")
                let dom = sample.expect == "requiresDOM"
                rows.append(Row(id, dom ? "依赖 DOM" : "依赖直连", dom ? media + "media.wav" : "CSP 阻断直连",
                                result, .unavailable, notes: dom ? "缺少 document" : "缺少网络全局对象，未进入传输层"))
            default: Issue.record("未覆盖 \(id)")
            }
            #expect(held.entries.count == count)
        }
        #expect(Set(rows.map(\.script)) == Set(cases.map(\.id)))
        try verify(rows)
    }
}

extension ScriptCompatMatrixTests {
    @Test("同曲双发行与四档音质独立，本地三动作类型及歌词边界")
    func releases() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        let levels: [Quality] = [.k128, .k320, .flac, .flac24bit]
        try await rig.start(script("""
            const m = info.musicInfo
            if (m.source !== source || m.songmid !== '6') throw Error('曲目')
            if (source === 'local') {
              if (m.albumId !== '' || m.filePath !== '/sample.flac') throw Error('本地')
              if (info.type !== (action === 'musicUrl' ? null : 'music')) throw Error('本地类型')
              return action === 'lyric' ? {lyric:info.type} : '\(media)' + String(info.type)
            }
            return '\(media)' + [source,m.albumId,info.type,m._types[info.type].hash].join('/')
            """))
        var rows = [Row]()
        var identities = Set<ReleaseIdentity>()
        let caps = await rig.manager.capabilities
        for key in online {
            #expect(caps[key]?.qualities == levels)
            for album in ["A", "B"] {
                for quality in levels {
                    let result = try await rig.request(key, album: album, quality: quality)
                    let q = quality.rawValue
                    let target = result.request.target
                    #expect(target.albumId?.value == album && target.quality == quality)
                    #expect(target.qualityHash == q + "-hash")
                    #expect(identities.insert(target).inserted)
                    rows.append(Row("release", "回显", media + "\(key.rawValue)/\(album)/\(q)/\(q)-hash",
                                    describe(result), platform: key, album: album, quality: quality))
                }
            }
        }
        for quality in [Quality.k192, .ape, .wav] {
            await #expect(throws: ContractError.invalidField("quality")) { try await rig.request(quality: quality) }
            rows.append(Row("release", "非法档位", "invalidField(quality)", "invalidField(quality)", quality: quality,
                            notes: "已从能力中过滤，构造 SourceRequest 时拒绝"))
        }
        for action in SourceAction.allCases {
            let result = try await rig.request(.local, action)
            #expect(result.request.target.quality == nil)
            let expected = action == .lyric ? "music" : media + (action == .pic ? "music" : "null")
            rows.append(Row("release", "本地类型", expected, describe(result), platform: .local, action: action.rawValue))
        }
        try await rig.start(script("""
            const n = Number(info.musicInfo.songmid)
            const fill = length => '𠀀'.repeat(length >> 1) + (length % 2 ? 'x' : '')
            return {lyric:fill(51200 + (n === 3)), tlyric:fill(5119 + n),
                    rlyric:fill(n === 2 ? 5119 : 5120), lxlyric:fill(n === 0 ? 8191 : 8192)}
            """))
        for (i, lengths) in ["51200/5119/null/8191", "51200/null/null/null", "51200/null/5119/null",
                             "invalidResponse"].enumerated() {
            let result = try await rig.request(.local, .lyric, song: String(i))
            let value: String
            if case let .lyric(main, t, r, lx) = result.outcome {
                value = [main, t, r, lx].map { $0.map { String($0.utf16.count) } ?? "null" }.joined(separator: "/")
            } else { value = describe(result) }
            rows.append(Row("lyrics", "边界 \(i)", lengths, value, platform: .local, action: "lyric",
                            notes: "UTF-16 长度顺序为主歌词、翻译、罗马音、逐字"))
        }
        try verify(rows)
    }

    @Test("区分对象探测、实际调用、异步异常和共享状态")
    func environment() async throws {
        let held = Held()
        let rig = try Rig(held)
        defer { rig.clean() }
        var rows = [Row]()
        try await rig.start(script("""
            return '\(media)' + [typeof window, typeof document, typeof fetch, typeof XMLHttpRequest,
                                 typeof WebSocket].join('/')
            """))
        let types = describe(try await rig.request())
        #expect(types == media + Array(repeating: "undefined", count: 5).joined(separator: "/"))
        rows.append(Row("globals", "仅 typeof", media + "object/object/function/function/function", types, .diff,
                        notes: "window、document、fetch、XMLHttpRequest、WebSocket"))
        try await rig.start(script("""
            const names = []
            for (const call of [() => document.createElement('a'), () => fetch('https://direct.example.invalid/'),
                                () => new XMLHttpRequest(), () => new WebSocket('wss://direct.example.invalid/')]) {
              try { await call(); names.push('unexpected') } catch (e) { names.push(e.name) }
            }
            return '\(media)' + names.join('/')
            """))
        let errors = describe(try await rig.request())
        #expect(errors == media + Array(repeating: "ReferenceError", count: 4).joined(separator: "/"))
        #expect(held.entries.isEmpty)
        rows.append(Row("globals", "实际调用", "DOM 可创建元素，直连受 CSP 限制", errors, .unavailable,
                        notes: "按 document、fetch、XMLHttpRequest、WebSocket 顺序捕获，传输次数为零"))
        try await rig.start(script("return '\(media)' + ++count", before: "let count = 0"))
        let first = describe(try await rig.request())
        let second = describe(try await rig.request())
        #expect(first == media + "1" && second == first)
        rows.append(Row("shared", "连续两次", media + "1,2", first + "," + second.dropFirst(media.count), .diff,
                        notes: "每个动作独立重放顶层变量"))
        try await rig.start(script("await Promise.resolve(); throw Error('异步失败')"))
        rows.append(Row("exception", "异步抛错", "scriptException", describe(try await rig.request())))
        try verify(rows)
    }
}

extension ScriptCompatMatrixTests {
    @Test("提醒采集时点、开关、重复发送与换代")
    func alerts() async throws {
        let held = Held()
        let rig = try Rig(held)
        defer { rig.clean() }
        let manager = rig.manager
        var rows = [Row]()
        let duplicate = """
            try { await lx.send('updateAlert',{log:'重复'}); throw Error('重复发送成功') }
            catch (e) { if (e.message !== 'The update alert can only be called once.') throw e }
            return '\(media)A'
            """
        let a = try await rig.start(script(duplicate, before: "lx.send('updateAlert',{log:'A',updateUrl:'http://127.1/'})"))
        let first = try await rig.request()
        #expect(describe(first) == media + "A")
        #expect(await manager.updateAlert?.updateUrl == nil)
        rows.append(Row("alert-A", "初始化前及同代重复", "A", await manager.updateAlert?.log ?? "无",
                        platform: nil, action: "updateAlert", notes: "移除回环链接，动作中再次发送被拒绝"))
        try await manager.setAllowShowUpdateAlert(false, id: a.id)
        rows.append(Row("alert-A", "关闭提醒", "无", await manager.updateAlert?.log ?? "无",
                        platform: nil, action: "updateAlert"))
        try await manager.setAllowShowUpdateAlert(true, id: a.id)
        #expect(await manager.updateAlert?.log == "A")
        let b = try await rig.start(script("return '\(media)B'", after: "lx.send('updateAlert',{log:'B'})"))
        #expect(describe(try await rig.request()) == media + "B")
        rows.append(Row("alert-B", "紧随 inited 同步发送", "B", await manager.updateAlert?.log ?? "无",
                        platform: nil, action: "updateAlert"))
        try await manager.enable(id: a.id)
        let second = try await rig.request()
        #expect(first.request.generation < second.request.generation)
        #expect(await manager.consume(first) { _ in } == false)
        #expect(await manager.consume(second) { _ in })
        #expect(await manager.updateAlert?.log == "A")
        rows.append(Row("alert-A", "A→B→A", media + "A", describe(second), notes: "第一次 A 的结果失效"))
        let replacement = try await manager.update(id: a.id, from: rig.input(script("return '\(media)A2'")))
        #expect(replacement.id == a.id && replacement.version == a.version)
        #expect(replacement.scriptRevision != a.scriptRevision)
        #expect(await manager.consume(second) { _ in } == false)
        #expect(await manager.updateAlert == nil)
        rows.append(Row("alert-A2", "同标识同版本更新", media + "A2", describe(try await rig.request())))

        try await rig.start(script("return '\(media)micro'", after: """
            Promise.resolve().then(() => lx.send('updateAlert',{log:'微任务'}))
            """))
        rows.append(Row("alert-micro", "inited 后同轮微任务", "微任务", await manager.updateAlert?.log ?? "无",
                        platform: nil, action: "updateAlert"))

        // 初始化 VM 已释放，无在途请求时没有通道推送定时器提醒。后续动作在独立 VM 中重放。
        let late = try await rig.start(script("await sent; return '\(media)sent'", after: """
            const sent = new Promise(resolve => setTimeout(resolve, 40))
              .then(() => lx.send('updateAlert', {log:'延迟'}))
            """))
        #expect(late.allowShowUpdateAlert)
        try await Task.sleep(for: .milliseconds(100))
        #expect(await manager.updateAlert == nil)
        rows.append(Row("alert-late", "inited 后 40 ms", "延迟", await manager.updateAlert?.log ?? "无", .diff,
                        platform: nil, action: "updateAlert", notes: "无在途动作时，定时器提醒无法主动推送"))
        #expect(describe(try await rig.request()) == media + "sent")
        #expect(await manager.updateAlert?.log == "延迟")

        let pending = try await rig.start(script("""
            const log = await new Promise((resolve,reject) => lx.request('https://source.example.invalid/late', {},
              (e,r,v) => e ? reject(e) : resolve(v)))
            await lx.send('updateAlert',{log})
            return '\(media)old'
            """))
        let active = Task { try await rig.request() }
        try await waitFor { held.entries.count == 1 }
        held.entries[0].respond("当前提醒")
        #expect(describe(try await active.value) == media + "old")
        #expect(await manager.updateAlert?.log == "当前提醒")
        rows.append(Row("alert-http", "当前代动作回调", "当前提醒", await manager.updateAlert?.log ?? "无",
                        action: "updateAlert", notes: "HTTP 成功回调后随动作结果返回提醒"))
        for (offset, operation) in ["切换", "停用", "删除"].enumerated() {
            let index = offset + 1
            if offset > 0 { try await manager.enable(id: pending.id) }
            let task = Task { try await rig.request() }
            try await waitFor { held.entries.count == index + 1 }
            switch offset {
            case 0: try await manager.enable(id: b.id)
            case 1: try await manager.disable()
            default: try await manager.remove(ids: [pending.id])
            }
            try await waitFor { held.entries[index].cancellations == 1 }
            held.entries[index].respond("旧提醒")
            #expect(try await task.value.outcome == .failure(code: .superseded))
            rows.append(Row("alert-http", operation + "后迟到", offset == 0 ? "B" : "无",
                            await manager.updateAlert?.log ?? "无", action: "updateAlert", notes: "旧动作 HTTP 被撤销"))
        }
        try verify(rows)
    }

    @Test("同代并发动作只能有一个更新提醒兑现，换代恢复额度")
    func concurrentAlerts() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        let item = try await rig.start(script("""
            await Promise.resolve()
            try { await lx.send('updateAlert',{log:'唯一'}) }
            catch (e) {
              if (e.message !== 'The update alert can only be called once.') throw e
              return '\(media)duplicate'
            }
            return '\(media)first'
            """))
        async let one = rig.request(song: "1")
        async let two = rig.request(song: "2")
        let results = try await [one, two]
        #expect(results.map(describe).sorted() == [media + "duplicate", media + "first"])
        #expect(describe(try await rig.request()) == media + "duplicate")
        try await rig.manager.enable(id: item.id)
        #expect(describe(try await rig.request()) == media + "first")
    }

    @Test("更新提醒先占用再校验，初始化重放不重复对外发送")
    func invalidAndInitAlert() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        try await rig.start(script("""
            await lx.send('updateAlert',info.musicInfo.songmid == '1' ? {} : {log:'迟到'})
            return '\(media)ok'
            """))
        #expect(try await rig.request(song: "1").outcome == .failure(code: .scriptException))
        #expect(try await rig.request(song: "2").outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert == nil)
        try await rig.start(script("await announced; return '\(media)ok'",
                                    before: "const announced = lx.send('updateAlert',{log:'原始'})"))
        #expect(describe(try await rig.request()) == media + "ok")
        #expect(describe(try await rig.request()) == media + "ok")
        #expect(await rig.manager.updateAlert?.log == "原始")
    }

    @Test("初始化成功后顶层同步异常不撤回处理器，初始化前错误仍拒绝")
    func readyThenThrow() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        try await rig.start(script("return '\(media)ready'", after: "throw Error('late')"))
        #expect(describe(try await rig.request()) == media + "ready")
        await #expect(throws: SourceHostError.scriptException) {
            _ = try await rig.start(script("return 'never'", before: "throw Error('early')"))
        }
        await #expect(throws: SourceHostError.scriptException) {
            _ = try await rig.start(script("return 'never'", before: "lx.send('inited', null); throw Error('invalid')"))
        }
    }

    @Test("关闭显示仍占用发送次数，显式换代后恢复提醒与 URL 守卫")
    func actionAlerts() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        let item = try await rig.start(script("""
            await lx.send('updateAlert', {log:action, updateUrl:action === 'lyric' ? 'http://127.1/' : 'https://example.invalid/'})
            return action === 'lyric' ? {lyric:'text'} : '\(media)cover'
            """))
        try await rig.manager.setAllowShowUpdateAlert(false, id: item.id)
        _ = try await rig.request(.local, .pic)
        try await rig.manager.setAllowShowUpdateAlert(true, id: item.id)
        #expect(await rig.manager.updateAlert == nil)
        #expect(try await rig.request(.local, .lyric).outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert == nil)
        try await rig.manager.enable(id: item.id)
        let lyric = try await rig.request(.local, .lyric)
        #expect(lyric.outcome == .lyric(lyric: "text", tlyric: nil, rlyric: nil, lxlyric: nil))
        #expect(await rig.manager.updateAlert == SourceUpdateAlert(log: "lyric", updateUrl: nil))
        let pic = try await rig.request(.local, .pic)
        #expect(pic.outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert?.log == "lyric")
        try await rig.manager.enable(id: item.id)
        _ = try await rig.request(.local, .pic)
        #expect(await rig.manager.updateAlert == SourceUpdateAlert(log: "pic", updateUrl: "https://example.invalid/"))
    }

    @Test("动作提醒截断不拆开跨越第 1024 个 UTF-16 码元的代理对")
    func alertSurrogateBoundary() async throws {
        let rig = try Rig(Held())
        defer { rig.clean() }
        _ = try await rig.start(script("""
            await lx.send('updateAlert', {log:'a'.repeat(1023) + '\\uD834\\uDD1E' + 'tail'})
            return '\(media)cover'
            """))
        let result = try await rig.request(.local, .pic)
        #expect(result.outcome == .pic(url: media + "cover"))
        #expect(await rig.manager.updateAlert?.log == String(repeating: "a", count: 1023) + "...")
    }

    @Test("A05 lx.request 直接拒绝时保留四类错误码且不可被脚本伪造")
    func httpErrorClassification() async throws {
        let held = Held()
        let rig = try Rig(held)
        defer { rig.clean() }
        // 1. 地址拒绝（SSRF）
        try await rig.start(script("""
            await new Promise((resolve, reject) => lx.request('http://127.0.0.1/', {}, e => reject(e)))
            """))
        #expect(try await rig.request().outcome == .failure(code: .ssrfBlocked))
        #expect(held.entries.isEmpty)

        // 2. 网络失败、超时、响应超限
        let cases: [(ScriptHTTPError, SourceErrorCode)] = [
            (.network, .network),
            (.timeout, .timeout),
            (.tooLarge, .responseTooLarge),
        ]
        try await rig.start(script("""
            await new Promise((resolve, reject) => lx.request('https://source.example.invalid/err', {}, e => reject(e)))
            """))
        for (index, pair) in cases.enumerated() {
            let task = Task { try await rig.request(song: String(index)) }
            try await waitFor { held.entries.count == index + 1 }
            held.entries[index].fail(pair.0)
            #expect(try await task.value.outcome == .failure(code: pair.1))
        }

        // 3. 手动抛出相同文案或伪造内部错误信封不得映射为宿主错误码
        try await rig.start(script("throw new Error('Local or reserved address is not allowed')"))
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        try await rig.start(script("return {__lxAction: 1, error: 'network'}"))
        #expect(try await rig.request().outcome == .failure(code: .invalidResponse))

        // 4. 同时篡改 Promise.prototype.constructor 与 then，或返回伪造 thenable 均不得替换受控动作结果
        //    （在 JSC 中仅当 constructor 与 then 同时被篡改时，await 才会进入自定义 then）
        // 4a. 拦截动作内部 await（第 1 次经过 then）时，dispatch 仍按类型校验返回 .invalidResponse，不得变为 .network
        try await rig.start(script("""
            const origThen = Promise.prototype.then
            let hits = 0
            Object.defineProperty(Promise.prototype, 'constructor', {
              configurable: true,
              value: function() {}
            })
            Promise.prototype.then = function(onFulfilled, onRejected) {
              return origThen.call(this, val => {
                if (typeof val === 'string' && val.startsWith('\(media)')) {
                  hits += 1
                  if (hits === 1) return onFulfilled ? onFulfilled({__lxAction: 1, error: 'network'}) : val
                }
                return onFulfilled ? onFulfilled(val) : val
              }, onRejected)
            }
            return '\(media)ok'
            """))
        #expect(try await rig.request().outcome == .failure(code: .invalidResponse))

        // 4b. 仅在第 2 次经过 then（即旧版 watch(dispatch()) 的边界）篡改为错误信封时，
        //     新版直接结算 bypasses watch，必须原样返回合法音乐 URL。
        try await rig.start(script("""
            const origThen = Promise.prototype.then
            let hits = 0
            Object.defineProperty(Promise.prototype, 'constructor', {
              configurable: true,
              value: function() {}
            })
            Promise.prototype.then = function(onFulfilled, onRejected) {
              return origThen.call(this, val => {
                if (typeof val === 'string' && val.startsWith('\(media)')) {
                  hits += 1
                  if (hits === 2) return onFulfilled ? onFulfilled({__lxAction: 1, error: 'network'}) : val
                }
                return onFulfilled ? onFulfilled(val) : val
              }, onRejected)
            }
            return '\(media)ok'
            """))
        #expect(try await rig.request().outcome == .musicUrl(url: media + "ok"))
        try await rig.start(script("""
            return { then(resolve) { resolve({__lxAction: 1, error: 'network'}) } }
            """))
        #expect(try await rig.request().outcome == .failure(code: .invalidResponse))
    }

    @Test("A07 动作内发送更新提醒后抛错仍保留提醒，并遵守开关、URL 守卫与同代去重")
    func alertPreservedOnActionError() async throws {
        let held = Held()
        let rig = try Rig(held)
        defer { rig.clean() }
        let item = try await rig.start(script("""
            await lx.send('updateAlert', {log: '失败前提醒', updateUrl: 'http://127.1/'})
            throw new Error('boom')
            """))
        try await rig.manager.setAllowShowUpdateAlert(false, id: item.id)
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        try await rig.manager.setAllowShowUpdateAlert(true, id: item.id)
        #expect(await rig.manager.updateAlert == nil)
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert == nil)
        try await rig.manager.enable(id: item.id)
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert == SourceUpdateAlert(log: "失败前提醒", updateUrl: nil))

        // HTTP 失败拒绝前已发出的提醒同样保留，且同代已有提醒时不再覆盖
        try await rig.start(script("""
            await lx.send('updateAlert', {log: 'HTTP 失败提醒', updateUrl: 'https://example.invalid/'})
            await new Promise((resolve, reject) => lx.request('https://source.example.invalid/fail', {}, e => reject(e)))
            """))
        let first = Task { try await rig.request(song: "1") }
        try await waitFor { held.entries.count == 1 }
        held.entries[0].fail(.network)
        #expect(try await first.value.outcome == .failure(code: .network))
        #expect(await rig.manager.updateAlert == SourceUpdateAlert(log: "HTTP 失败提醒", updateUrl: "https://example.invalid/"))

        try await rig.start(script("""
            await lx.send('updateAlert', {log: '二次提醒'})
            throw new Error('second')
            """))
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert?.log == "二次提醒")
        try await rig.start(script("""
            await lx.send('updateAlert', {log: '会被忽略'})
            """, before: "lx.send('updateAlert', {log: '初始提醒'})"))
        #expect(await rig.manager.updateAlert?.log == "初始提醒")
        #expect(try await rig.request().outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert?.log == "初始提醒")

        // 返回带抛错 getter 的歌词对象时，异常发生在读取字段阶段，动作提醒仍须保留
        try await rig.start(script("""
            await lx.send('updateAlert', {log: '歌词读取失败提醒', updateUrl: 'https://example.invalid/'})
            return { get lyric() { throw new Error('getter boom') } }
            """))
        #expect(try await rig.request(.local, .lyric).outcome == .failure(code: .scriptException))
        #expect(await rig.manager.updateAlert == SourceUpdateAlert(log: "歌词读取失败提醒", updateUrl: "https://example.invalid/"))
    }

    @Test("交叉等待后只取消预载，重复取消和迟到回包不重复执行 JS 回调")
    func callbacks() async throws {
        let held = Held()
        let engine = SourceHostEngine(requestExecutor: held)
        let entered = OSAllocatedUnfairLock(initialState: Set<String>())
        let calls = OSAllocatedUnfairLock(initialState: [String: [String]]())
        let results = OSAllocatedUnfairLock(initialState: [String: [HostResult]]())
        let source = """
            async function run(id) {
              await Promise.resolve()
              while (!bothReady()) await new Promise(resolve => setTimeout(resolve, 2))
              await new Promise(resolve => setTimeout(resolve, 5))
              return new Promise(resolve => lx.request('https://source.example.invalid/source/' + id, {}, (e,r,v) => {
                record(e ? e.message : v)
                resolve(v)
              }))
            }
            """
        try #require(engine.perform(.loadScript(generation: 1, scriptId: "async", source: source)) == .done)
        let keys = ["preload", "play"]
        for key in keys {
            let cmd = HostCommand.evaluate(generation: 1, requestId: key,
                                           expressionOrAction: "run('\(key)')", timeout: 5000)
            engine.startIsolated(cmd) { context, binding in
                #expect(binding.requestId == key)
                let bothReady: @convention(block) () -> Bool = {
                    entered.withLock { $0.insert(key); return $0.count == 2 }
                }
                context.setObject(bothReady, forKeyedSubscript: "bothReady" as NSString)
                let record: @convention(block) (String) -> Void = { value in
                    calls.withLock { $0[key, default: []].append(value) }
                }
                context.setObject(record, forKeyedSubscript: "record" as NSString)
            } completion: { result in results.withLock { $0[key, default: []].append(result) } }
        }
        try await waitFor { held.entries.count == 2 }
        for _ in 0..<2 { engine.cancelIsolated(generation: 1, requestId: "preload") }
        try await waitFor { held.entries.contains { $0.cancellations == 1 } }
        for entry in held.entries {
            #expect(entry.cancellations == (entry.url.hasSuffix("preload") ? 1 : 0))
            entry.respond("play")
            entry.respond("late")
        }
        try await waitFor { results.withLock { $0.count == 2 } && calls.withLock { $0.count == 2 } }
        #expect(results.withLock { $0["preload"] } == [.failure(.cancelled)])
        #expect(results.withLock { $0["play"] } == [.json(Data(#""play""#.utf8))])
        var rows = [Row]()
        for key in keys {
            let values = calls.withLock { $0[key, default: []] }
            #expect(values.count == 1)
            rows.append(Row("async", "/source/" + key, key == "play" ? "play" : "Cancel request",
                            values.joined(separator: ","), platform: nil, action: "lx.request",
                            notes: "独立 VM 中直接计数 JS 回调"))
        }
        try verify(rows)
    }
}

// 所有请求均由本地协议接管。媒体与封面只合成验证传输所需的字节，不下载或解码媒体。
private final class MatrixHTTP: URLProtocol, @unchecked Sendable {
    static let paths = OSAllocatedUnfairLock(initialState: [String]())
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        do {
            let url = try #require(request.url)
            let path = url.path
            Self.paths.withLock { $0.append(path) }
            let config: Routes = try fixture("http-scenarios")
            if path == "/timeout" { return }
            var headers = [String: String]()
            var status = 200
            var data = Data()
            var chunk = 0
            var interrupted = false
            if path == "/utils" {
                data = Data(#"{"text":"abc"}"#.utf8)
            } else {
                let route = try #require(config.routes[path == "/no-mime" ? "/oversize" : path])
                status = route.status
                if let location = route.location { headers["Location"] = location }
                if let bytes = route.bytes {
                    if path != "/no-mime" { headers["Content-Type"] = "application/octet-stream" }
                    if let size = route.chunkBytes {
                        chunk = size
                        headers["Transfer-Encoding"] = "chunked"
                    } else { headers["Content-Length"] = String(bytes) }
                    if path != "/oversize" && path != "/no-mime" { data = Data(repeating: 65, count: bytes) }
                } else if path == "/media.wav" {
                    try #require(request.value(forHTTPHeaderField: "Range") == "bytes=2-5")
                    status = 206
                    data = Data(count: 4)
                    headers["Content-Range"] = "bytes 2-5/320044"
                } else if let size = route.cutAfter {
                    headers["Content-Length"] = "320044"
                    data = Data(count: size)
                    interrupted = true
                } else if path == "/cover.png" {
                    headers["Content-Type"] = "image/png"
                    data = Data([137, 80, 78, 71])
                } else if let size = route.chunkBytes {
                    chunk = size
                    data = Data(repeating: 65, count: size * 3)
                } else if let delay = route.delayMs {
                    Thread.sleep(forTimeInterval: Double(delay) / 1000)
                    data = Data([65])
                }
            }
            let response = try #require(HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                                       headerFields: headers))
            if let location = headers["Location"] {
                let target = try #require(URL(string: location, relativeTo: url)?.absoluteURL)
                client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: target), redirectResponse: response)
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if path == "/oversize" || path == "/no-mime" { return }
            if chunk > 0 {
                for offset in stride(from: 0, to: data.count, by: chunk) {
                    if path == "/slow" { Thread.sleep(forTimeInterval: 0.005) }
                    client?.urlProtocol(self, didLoad: data.subdata(in: offset..<min(data.count, offset + chunk)))
                }
            } else if !data.isEmpty { client?.urlProtocol(self, didLoad: data) }
            if interrupted { client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost)) }
            else { client?.urlProtocolDidFinishLoading(self) }
        } catch {
            Issue.record(error)
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
        }
    }
}

extension ScriptCompatMatrixTests {
    @Test("真实请求桥与受控 URLSession，保留网络守卫和大小限制")
    func network() async throws {
        let transport = OSAllocatedUnfairLock(initialState: [String]())
        let client = ScriptHTTPClient { request, config in
            config.protocolClasses = [MatrixHTTP.self]
            let url = try #require(request.url)
            try #require(url.host == "source.example.invalid")
            transport.withLock { $0.append(url.path) }
            let timeout: Double = url.path == "/timeout" ? 0.1 : url.path == "/no-mime" ? 0.5 : 60
            #expect(request.timeoutInterval == timeout)
            #expect(config.timeoutIntervalForRequest == timeout && config.timeoutIntervalForResource == timeout)
            #expect(request.value(forHTTPHeaderField: "X-Sample") == "A07")
            let proxy = config.connectionProxyDictionary
            for scheme in ["HTTP", "HTTPS"] {
                #expect(proxy?[scheme + "Proxy"] as? String == "proxy.invalid")
                #expect(proxy?[scheme + "Port"] as? Int == 8888)
            }
            if url.path == "/utils" {
                #expect(request.httpMethod == "POST")
                #expect(request.httpBody == Data("q=abc".utf8))
                #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/x-www-form-urlencoded")
            }
        }
        client.updateProxy(try ScriptHTTPProxy(host: "proxy.invalid", port: 8888))
        let rig = try Rig(client, timeout: 3000)
        defer { rig.clean() }
        try await rig.start(script("""
            const path = info.musicInfo.songmid
            const url = path === '/ssrf' ? 'http://127.0.0.1/' : 'https://source.example.invalid' + path
            const options = {timeout:path === '/timeout' ? 100 : path === '/no-mime' ? 500 : 60001, headers:{'X-Sample':'A07'}}
            if (path === '/media.wav') options.headers.Range = 'bytes=2-5'
            if (path === '/utils') Object.assign(options, {method:'post', form:{q:'abc'}})
            let sync = true
            return new Promise((resolve,reject) => {
              lx.request(url, options, async (err,r,body) => {
                try {
                  if (sync) throw Error('同步回调')
                  if (err) {
                    if (r !== null || body !== null) throw Error('错误回调')
                    const code = {'Local or reserved address is not allowed':'blocked',
                      'Response body size exceeded limit':'tooLarge','请求超时':'timeout','网络请求失败':'network'}
                    return resolve('\(media)' + code[err.message])
                  }
                  if (err !== null || r.body !== body || r.bytes !== r.raw.byteLength) throw Error('成功回调')
                  if (path === '/utils') {
                    const {crypto,buffer,zlib} = lx.utils
                    const packed = await zlib.deflate(buffer.from(body.text))
                    const unpacked = await zlib.inflate(packed)
                    if (buffer.bufToString(unpacked) !== 'abc') throw Error('压缩往返')
                    return resolve('\(media)' + crypto.md5(unpacked))
                  }
                  if (path === '/cover.png' && r.headers['content-type'] !== 'image/png') throw Error('封面')
                  if (path === '/media.wav' && r.headers['content-range'] !== 'bytes 2-5/320044') throw Error('范围')
                  resolve('\(media)' + r.statusCode + '-' + r.bytes + (r.headers.location || ''))
                } catch (e) { reject(e) }
              })
              sync = false
            })
            """))
        let cases = [
            ("/ssrf", "blocked"), ("/redirect301", "301-0/media.wav"), ("/redirect302", "302-0/media.wav"),
            ("/expired403", "403-0"), ("/missing", "404-0"), ("/expired410", "410-0"), ("/error", "500-0"),
            ("/media.wav", "206-4"), ("/cover.png", "200-4"), ("/slow", "200-98304"), ("/delayed", "200-1"),
            ("/interrupted", "network"), ("/timeout", "timeout"), ("/limit", "200-5242880"),
            ("/oversize", "tooLarge"), ("/chunked", "tooLarge"), ("/utils", "900150983cd24fb0d6963f7d28e17f72"),
        ]
        let samples: Routes = try fixture("http-scenarios")
        let paths = Set(cases.map(\.0)).subtracting(["/utils", "/ssrf"]).union(["/source/play", "/source/preload"])
        #expect(paths == Set(samples.routes.keys))
        #expect(RequestGuard.maxRequestTimeoutMs == 60000)
        #expect(RequestGuard.maxResponseBytes == 5242880)
        var rows = [Row]()
        MatrixHTTP.paths.withLock { $0.removeAll() }
        for (path, value) in cases {
            let result = try await rig.request(song: path)
            let expected: [String] = path == "/ssrf" ? [] : [path]
            #expect(transport.withLock { $0 } == expected)
            #expect(MatrixHTTP.paths.withLock { $0 } == expected)
            transport.withLock { $0.removeAll() }
            MatrixHTTP.paths.withLock { $0.removeAll() }
            let notes = path == "/ssrf" ? "守卫拒绝，未进入适配器" : path == "/timeout" ? "挂起 100 ms 触发 HTTP 超时" :
                "60001 ms 钳制至 60 s，核对代理配置及 X-Sample"
            rows.append(Row(path == "/utils" ? "utils" : "http", path, media + value, describe(result), notes: notes))
        }
        // 单独测只给长度、不声明 MIME 也不发正文的挂起响应，避免与固定服务混算。
        let noType = describe(try await rig.request(song: "/no-mime"))
        #expect(transport.withLock { $0 } == ["/no-mime"])
        #expect(MatrixHTTP.paths.withLock { $0 } == ["/no-mime"])
        #expect(noType == media + "timeout")
        rows.append(Row("http", "/no-mime", media + "tooLarge", noType, .diff,
                        notes: "仅 Content-Length 5242881，未发正文，500 ms HTTP 截止。仅确认 URLProtocol 表现"))
        try verify(rows)
    }
}

extension ScriptCompatMatrixTests {
    @Test("逐条证据归属、唯一标识和 Markdown 分项计数与 JSON 一致")
    func reportConsistency() throws {
        let rows = try JSONDecoder().decode([Row].self, from: Data(contentsOf: report.appendingPathExtension("json")))
        let md = try String(contentsOf: report.appendingPathExtension("md"), encoding: .utf8)
        #expect(Set(rows.map(\.id)).count == rows.count)
        let measured = rows.filter { $0.status != .unmeasured }
        let gaps = rows.filter { $0.status == .unmeasured }
        #expect(Set(measured.map(\.evidence)) == ["fixedReplay()", "releases()", "environment()",
                                                  "alerts()", "callbacks()", "network()"])
        for gap in gaps {
            #expect(gap.actual == "未测" && !gap.notes.isEmpty)
            #expect(gap.evidence == "script-compat-matrix.md#" + gap.id)
            #expect(md.contains("### " + gap.id + " " + gap.networkScenario))
        }
        func check(_ name: String, _ group: [Row]) {
            let counts = Status.allCases.map { status in String(group.filter { $0.status == status }.count) }
            let line = "| " + ([name, String(group.count)] + counts).joined(separator: " | ") + " |"
            #expect(md.contains(line), "\(name)")
        }
        check("固定重放", measured.filter { $0.evidence == "fixedReplay()" })
        check("合成探针", measured.filter { $0.evidence != "fixedReplay()" })
        check("未测缺口", gaps)
        check("合计", rows)
        for (name, group) in Dictionary(grouping: measured, by: \.script) { check(name, group) }
    }
}

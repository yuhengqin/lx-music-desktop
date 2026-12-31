import Darwin
import Foundation
import LXDomain
import LXNetwork
import LXPlatformJS
import Testing
import os
import zlib
@_spi(HostCheck) @testable import LXSource
@testable import LXSourceHostRuntime

private final class Transfers: ScriptRequestExecutor {
    struct Entry: Sendable {
        let request: ScriptHTTPRequest
        let completion: ScriptHTTPCompletion
        var cancelled = false
    }
    private let state = OSAllocatedUnfairLock(initialState: [Entry]())
    var entries: [Entry] { state.withLock { $0 } }

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        let index = state.withLock { entries in
            entries.append(Entry(request: request, completion: completion))
            return entries.count - 1
        }
        return { [state] in state.withLock { $0[index].cancelled = true } }
    }

    func reply(_ index: Int, _ data: Data, status: Int = 200, headers: [String: String] = [:]) {
        entries[index].completion(.success(ScriptHTTPResponse(statusCode: status, statusMessage: "",
                                                               headers: headers, raw: data)))
    }
}

private struct ReverseChannel: ScriptRequestExecutor {
    let broker: HTTPBroker
    let generation: UInt64
    let id: String?

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        do {
            let identity = HTTPIdentity(instanceId: "测试宿主", generation: generation, requestId: id, transferId: UUID())
            let key = try PropertyListEncoder().encode(identity)
            broker.transfer(try PropertyListEncoder().encode(request), identity: key) { data in
                switch try? PropertyListDecoder().decode(HTTPReply.self, from: data) {
                case .response(let response): completion(.success(response))
                case .failure(let error): completion(.failure(error))
                case nil: Issue.record("无法解码反向回包")
                }
            }
            return { broker.cancelTransfer(key) }
        } catch {
            Issue.record(error)
            completion(.failure(.network))
            return {}
        }
    }
}

// 两条连接绑定同一进程身份。终止任一连接的宿主会中断该进程上的全部连接。
private final class SharedProcess: Sendable {
    private struct State {
        var connections = Set<UUID>()
        var kills = 0
    }
    private let peers = HostPeers()
    private let state = OSAllocatedUnfairLock(initialState: State())
    var kills: Int { state.withLock { $0.kills } }
    var connections: Int { state.withLock { $0.connections.count } }

    var identity: HostProcess { HostProcess(pid: 1234, startTime: UInt64(kills + 1)) }

    func attach(_ peer: HostProcess, id: UUID, disconnect: @escaping DisconnectHandler) throws {
        guard peer == identity else { throw SourceHostError.hostUnavailable }
        try peers.bind(peer, id: id, disconnect: disconnect)
        _ = state.withLock { $0.connections.insert(id) }
    }

    func detach(_ peer: HostProcess, id: UUID) {
        peers.remove(peer, id: id)
        _ = state.withLock { $0.connections.remove(id) }
    }

    func terminate(_ peer: HostProcess) async throws {
        try await peers.terminate(peer) { [state] in
            state.withLock {
                guard peer.startTime == UInt64($0.kills + 1) else { return }
                $0.kills += 1
                $0.connections.removeAll()
            }
        }
    }
}

private final class Replies: Sendable {
    typealias Delivery = @Sendable () -> Void
    let held = OSAllocatedUnfairLock(initialState: [Delivery]())
    let stall = OSAllocatedUnfairLock(initialState: false)
    let failUnload = OSAllocatedUnfairLock(initialState: false)
    let retired = OSAllocatedUnfairLock(initialState: [UInt64]())
    let process = SharedProcess()
    let cancellations = OSAllocatedUnfairLock(initialState: [UInt64]())
    let holdCancel = OSAllocatedUnfairLock(initialState: false)
    let acknowledgements = OSAllocatedUnfairLock(initialState: [Delivery]())
}

// 只替换传输，保留握手、会话调度、引擎、反向授权、超时和撤权。
private final class TestConnection: HostConnection {
    let engine: SourceHostEngine
    let broker: HTTPBroker
    let replies: Replies
    var generation: UInt64?
    private let id = UUID()
    private let disconnect: DisconnectHandler
    private var peer: HostProcess?

    init(_ executor: Transfers, _ replies: Replies, disconnect: @escaping DisconnectHandler) {
        let broker = HTTPBroker(executor)
        self.disconnect = {
            broker.invalidate()
            disconnect()
        }
        self.broker = broker
        self.replies = replies
        engine = SourceHostEngine { ReverseChannel(broker: broker, generation: $0, id: $1) }
    }

    deinit { if let peer { replies.process.detach(peer, id: id) } }

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        let bound = HostProcess(pid: pid, startTime: startTime)
        try replies.process.attach(bound, id: id, disconnect: disconnect)
        peer = bound
        return bound
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        let command = request.command
        switch command {
        case .loadScript, .checkSyntax:
            do {
                let wire = try PropertyListEncoder().encode(request)
                #expect(wire.count <= HostCommand.wireLimit)
                #expect(try PropertyListDecoder().decode(HostRequest.self, from: wire).command == command)
            } catch { Issue.record(error) }
        default: break
        }
        broker.prepare(request)
        let deliver: @Sendable (HostResult) -> Void = { [broker, replies] result in
            broker.revoke(request)
            let send: Replies.Delivery = {
                reply(.success(HostReply(generation: command.generation, requestId: command.requestId,
                                         instanceId: "测试宿主", result: result)))
            }
            if request.mode == .cancel && replies.holdCancel.withLock({ $0 }) {
                replies.acknowledgements.withLock { $0.append(send) }
            } else if request.mode == .isolated && replies.stall.withLock({ $0 }) {
                replies.held.withLock { $0.append(send) }
            } else { send() }
        }
        if case .loadScript = command { generation = command.generation }
        if case .unloadScript(let current) = command {
            replies.retired.withLock { $0.append(current) }
            if replies.failUnload.withLock({ $0 }) { return deliver(.failure(.hostUnavailable)) }
        }
        switch request.mode {
        case .isolated: engine.startIsolated(command, completion: deliver)
        case .cancel:
            replies.cancellations.withLock { $0.append(command.generation!) }
            engine.cancelIsolated(generation: command.generation!, requestId: command.requestId!) { deliver(.done) }
        case .regular where command == .ping:
            let process = replies.process.identity
            deliver(.pid(process.pid, startTime: process.startTime))
        case .regular: deliver(engine.perform(command))
        }
    }

    func revokeHTTP() { broker.invalidate() }

    func invalidate() -> HostCleanup? {
        #expect(broker.usage.count == 0)
        if let generation { _ = engine.perform(.unloadScript(generation: generation)) }
        guard let peer else { return nil }
        return { [process = replies.process] in try await process.terminate(peer) }
    }
}

private func until(_ done: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while !done(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(3)) }
    try #require(done())
}

private struct Fixture: Sendable {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    var directory: URL { root.appendingPathComponent("音源") }
    var file: URL { directory.appendingPathComponent("user_api.json") }
    let transfers = Transfers()
    let replies = Replies()
    let failure = OSAllocatedUnfairLock<POSIXErrorCode?>(initialState: nil)
    let changes = OSAllocatedUnfairLock(initialState: [SourceInvalidation]())

    init() throws { try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false) }
    func clean() throws { try FileManager.default.removeItem(at: root) }

    func persistedScripts() throws -> [SourceScript] {
        try JSONDecoder().decode(SourceIndex.self, from: Data(contentsOf: file)).userApis.map(\.metadata)
    }

    func manager(timeout: Int = 20_000, downloadTimeout: Int = 60_000) throws -> SourceManager {
        let storage = try SourceStorage(directory: directory) {
            if let error = failure.withLock({ $0 }) { throw POSIXError(error) }
        }
        let host = SourceHostSession { TestConnection(transfers, replies, disconnect: $0) }
        return try SourceManager(storage: storage, host: host,
            download: SourceDownload(executor: transfers, timeout: downloadTimeout), timeout: timeout,
            invalidate: { event in changes.withLock { $0.append(event) } })
    }

    func input(_ text: String) throws -> SourceImport { try input(Data(text.utf8)) }
    func input(_ data: Data) throws -> SourceImport {
        let file = root.appendingPathComponent(UUID().uuidString + ".js")
        try data.write(to: file)
        return .local(file)
    }

    func holdNext(_ count: Int, _ operation: @escaping @Sendable () async throws -> SourceResult) async throws
        -> Task<SourceResult, any Error> {
        replies.stall.withLock { $0 = true }
        let task = Task { try await operation() }
        try await until { replies.held.withLock { $0.count } == count }
        replies.stall.withLock { $0 = false }
        return task
    }
}

private func script(_ name: String, handler: String = "", initBody: String = "") -> String {
    """
    /**
     * @name \(name)
     * @version 1.0
     * @author 作者
     * @homepage https://example.invalid/
     * @description 描述
     */
    lx.on(lx.EVENT_NAMES.request, async function({source, action, info}) {
      \(handler)
      return 'https://media.invalid/\(name)'
    })
    const sources = {local:{type:'music',actions:['pic','lyric','musicUrl']}}
    for (const key of ['kw','kg','tx','wy','mg']) {
      sources[key] = {type:'music',actions:['pic','musicUrl','musicUrl'],qualitys:['wav','flac','128k','128k']}
    }
    \(initBody)
    lx.send(lx.EVENT_NAMES.inited, {sources})
    """
}

private func music(_ source: MusicSource = .kw, album: String = "甲") throws -> LegacyJSON {
    let file = source == .local ? #""filePath":"/样本.flac","ext":"flac""# : #""songId":10"#
    return try LegacyJSON(Data("""
    {"source":"\(source.rawValue)","id":"曲目","name":"歌名","singer":"歌手","interval":null,
     "meta":{\(file),"albumId":"\(album)","hash":"曲目哈希","id":22,"copyrightId":"版权",
             "_qualitys":{"128k":{"hash":"音质哈希"}},"picUrl":"封面","secret":"不可转发"}}
    """.utf8))
}

private func fetch(_ manager: SourceManager, _ source: MusicSource = .kw, _ action: SourceAction = .musicUrl,
                   album: String = "甲") async throws -> SourceResult {
    try await manager.request(musicInfo: music(source, album: album), action: action,
                              quality: source == .local ? nil : .k128, accountScope: "匿名")
}

@Test("五平台按声明取址，本地三动作保留类型，按旧版规则筛选声明和规范化歌词")
func lifecycleActions() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let body = script("A", handler: """
        const m = info.musicInfo
        if (this !== lx || lx.version !== '2.0.0' || lx.env !== 'desktop' ||
            lx.currentScriptInfo.author !== '作者' || !lx.currentScriptInfo.rawScript.startsWith('/**') ||
            'meta' in m || 'secret' in m || 'accountScope' in arguments[0] || 'requestId' in arguments[0] ||
            m.name !== '歌名' || m.img !== '封面' || m.interval !== null) throw 1
        if (source === 'local') {
          if ('songmid' in m || m.filePath !== '/样本.flac' || m.albumId !== '' ||
              info.type !== (action === 'musicUrl' ? null : 'music')) throw 2
          if (action === 'lyric') return {lyric:'词'.repeat(51200), tlyric:'译'.repeat(5120), rlyric:1,
                                         lxlyric:'逐'.repeat(8191), extra:5}
        } else if (m.songmid !== 10 || m._types['128k'].hash !== '音质哈希' || info.type !== '128k' ||
                   source === 'kg' && m.hash !== '曲目哈希' || source === 'tx' && m.songId !== 22 ||
                   source === 'mg' && m.copyrightId !== '版权') throw 3
        """, initBody: """
        sources.xm = sources.kw
        lx.send('updateAlert',{log:'更新',updateUrl:'http://127.1/'})
        """)
    let entry = try await manager.importScript(f.input(body))
    #expect(try await manager.script(id: entry.id) == body)
    try await manager.enable(id: entry.id)
    #expect(await manager.updateAlert == SourceUpdateAlert(log: "更新", updateUrl: nil))
    try await manager.setAllowShowUpdateAlert(false, id: entry.id)
    #expect(await manager.updateAlert == nil)
    let caps = await manager.capabilities
    #expect(caps.count == 6)
    #expect(caps[.local]?.actions == [.musicUrl, .lyric, .pic])
    #expect(caps[.local]?.qualities == [])
    for source in MusicSource.allCases {
        if source != .local {
            #expect(caps[source]?.actions == [.musicUrl])
            #expect(caps[source]?.qualities == [.k128, .flac])
        }
        let result = try await fetch(manager, source)
        #expect(result.outcome == .musicUrl(url: "https://media.invalid/A"))
        #expect(result.expiresAt == nil)
    }
    #expect(try await fetch(manager, .local, .pic).outcome == .pic(url: "https://media.invalid/A"))
    let lyrics = try await fetch(manager, .local, .lyric)
    #expect(lyrics.outcome == .lyric(lyric: String(repeating: "词", count: 51200), tlyric: nil, rlyric: nil,
                                     lxlyric: String(repeating: "逐", count: 8191)))
    let other = try await fetch(manager, album: "乙")
    let first = try await fetch(manager)
    #expect(first.request.target != other.request.target)
    let invalid = try await manager.request(musicInfo: music(), action: .musicUrl, quality: .k320, accountScope: "匿名")
    #expect(invalid.outcome == .failure(code: .unsupportedQuality))
}

@Test("拒绝未声明动作、私网或非法地址及超限主歌词，逐字歌词达到 8192 时清空")
func lifecycleInvalid() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let entry = try await manager.importScript(f.input(script("A", handler: """
        if (source === 'kw') return 'https://[::ffff:10.0.0.1]/'
        if (source === 'kg') return 'https://example.invalid/' + 'a'.repeat(2048)
        if (source === 'tx') return {url:'https://example.invalid/'}
        if (action === 'pic') return 'file:///样本'
        if (action === 'lyric') return {lyric:'词'.repeat(51201)}
        """, initBody: "sources.wy.type = 'video'; sources.mg.actions = ['pic']")))
    try await manager.enable(id: entry.id)
    for (source, code) in [(MusicSource.kw, SourceErrorCode.ssrfBlocked), (.kg, .invalidResponse),
                           (.tx, .invalidResponse), (.wy, .unsupportedAction), (.mg, .unsupportedAction)] {
        #expect(try await fetch(manager, source).outcome == .failure(code: code))
    }
    for action in [SourceAction.pic, .lyric] {
        #expect(try await fetch(manager, .local, action).outcome == .failure(code: .invalidResponse))
    }
    try await manager.update(id: entry.id, from: f.input(script("A", handler: """
        return {lyric:'',tlyric:'译',rlyric:'音'.repeat(5120),lxlyric:'字'.repeat(8192)}
        """)))
    #expect(try await fetch(manager, .local, .lyric).outcome == .lyric(lyric: "", tlyric: "译", rlyric: nil, lxlyric: nil))
}

@Test("原文与旧版 zlib 索引迁移保留标识、换行和摘要，损坏记录不触发重写")
func lifecycleMigration() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    try FileManager.default.createDirectory(at: f.directory, withIntermediateDirectories: false)
    let raw = "/**\r\n * @name 旧音源\r\n * @version 1.0\r\n */\r\nvoid 0;\r\n"
    let encoded = "gz_eJzT19Li5VLQUnDIS8xNVXg2ffnL+Zuf7ZoAEStLLSrOzM9TMNQzAAno83KV5WemKBhY83IBAA5REQY="
    let legacy = try JSONSerialization.data(withJSONObject: ["userApis": [
        ["id":"A","script":encoded], ["id":"B","version":"1","name":"B","script":"test-B"]
    ]])
    try legacy.write(to: f.file)
    let imported: SourceScript
    do {
        let manager = try f.manager()
        #expect(try await manager.script(id: "A") == raw)
        #expect(try await manager.script(id: "B") == "test-B")
        #expect(try Data(contentsOf: f.file) == legacy)
        let old = try #require(await manager.scripts.first)
        #expect(old.name == "旧音源" && old.version == "1.0" && !old.allowShowUpdateAlert && !old.enabled)
        #expect(old.scriptRevision == "9f071c354321c2f83742583787f770433fae93437dccc3b26ff75ed6bf21992e")
        await #expect(throws: SourceStorageError.duplicate("A")) { try await manager.importScript(f.input(raw)) }
        try await manager.remove(ids: ["A"])
        imported = try await manager.importScript(f.input(encoded))
        #expect(imported.scriptRevision == old.scriptRevision)
        #expect(imported.createdAt != nil && imported.origin != nil && imported.allowShowUpdateAlert)
    }
    #expect(try await f.manager().script(id: imported.id) == raw)
    let bad = Data(#"{"userApis":[{"id":"A","script":"gz_aA=="}]}"#.utf8)
    try bad.write(to: f.file)
    #expect(throws: SourceStorageError.invalidCompression) { try f.manager() }
    #expect(try Data(contentsOf: f.file) == bad)
}

private func compressScript(_ data: Data) throws -> Data {
    var size = compressBound(uLong(data.count))
    var output = Data(count: Int(size))
    let status = output.withUnsafeMutableBytes { out in
        data.withUnsafeBytes { input in
            compress(out.bindMemory(to: Bytef.self).baseAddress, &size,
                     input.bindMemory(to: Bytef.self).baseAddress, uLong(data.count))
        }
    }
    try #require(status == Z_OK)
    output.count = Int(size)
    return output
}

@Test("限制原文、压缩输入与解压输出，拒绝损坏流、尾随数据、非法编码、链接和非普通文件")
func lifecycleLocalLimits() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let raw = Data(repeating: 65, count: HostCommand.scriptLimit)
    let compressed = try compressScript(raw)
    let prefix = Data("gz_".utf8)
    #expect(try StoredScript.decode(prefix + compressed.base64EncodedData()).utf8.count == HostCommand.scriptLimit)
    let bomb = try compressScript(raw + Data([65]))
    for data in [prefix + bomb.base64EncodedData(), raw + Data([65]),
                 Data(repeating: 65, count: RequestGuard.maxResponseBytes + 1)] {
        await #expect(throws: SourceStorageError.tooLarge) { try await manager.importScript(f.input(data)) }
    }
    for data in [prefix + compressed.dropLast().base64EncodedData(), prefix + (compressed + Data([1])).base64EncodedData(),
                 Data("gz_%%%".utf8)] {
        await #expect(throws: SourceStorageError.invalidCompression) { try await manager.importScript(f.input(data)) }
    }
    for data in [Data([255]), Data("void 0".utf8), Data()] {
        await #expect(throws: SourceStorageError.invalidScript) { try await manager.importScript(f.input(data)) }
    }
    let target = f.root.appendingPathComponent("原文.js")
    let link = f.root.appendingPathComponent("链接")
    let parent = f.root.appendingPathComponent("目录链接")
    try Data(script("A").utf8).write(to: target)
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: target)
    try FileManager.default.createSymbolicLink(at: parent, withDestinationURL: f.root)
    for url in [link, parent.appendingPathComponent("原文.js"), f.root, f.root.appendingPathComponent("缺失")] {
        await #expect(throws: (any Error).self) { try await manager.importScript(.local(url)) }
    }
    #expect(await manager.scripts.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: f.file.path))
}

@Test("在线导入复核地址、状态、大小和超时，失败不覆盖，迟到下载不能恢复被删除项")
func lifecycleOnline() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager(downloadTimeout: 300)
    let url = "https://example.invalid/脚本.js"
    let valid = Data(script("A").utf8)
    await #expect(throws: ScriptHTTPError.blocked) { try await manager.importScript(.online("http://127.1/")) }
    #expect(f.transfers.entries.isEmpty)
    let initial = Task { try await manager.importScript(.online(url)) }
    try await until { f.transfers.entries.count == 1 }
    f.transfers.reply(0, valid)
    let saved = try await initial.value
    #expect(saved.origin == url)
    try await manager.enable(id: saved.id)
    let prior = try Data(contentsOf: f.file)
    for i in 1...5 {
        let update = Task { try await manager.update(id: saved.id, from: .online(url)) }
        try await until { f.transfers.entries.count == i + 1 }
        switch i {
        case 1:
            f.transfers.reply(i, valid, status: 302, headers: ["Location":"http://localhost/"])
            await #expect(throws: SourceStorageError.httpStatus(302)) { try await update.value }
        case 2:
            f.transfers.reply(i, Data(repeating: 65, count: RequestGuard.maxResponseBytes + 1))
            await #expect(throws: ScriptHTTPError.tooLarge) { try await update.value }
        case 3:
            f.transfers.reply(i, valid, headers: ["CONTENT-LENGTH":"5242881"])
            await #expect(throws: ScriptHTTPError.tooLarge) { try await update.value }
        case 4:
            f.transfers.reply(i, Data("无效".utf8))
            await #expect(throws: SourceStorageError.invalidScript) { try await update.value }
        default:
            await #expect(throws: ScriptHTTPError.timeout) { try await update.value }
            #expect(f.transfers.entries[i].cancelled)
        }
        f.transfers.reply(i, Data(script("B").utf8))
        #expect(try Data(contentsOf: f.file) == prior)
        #expect(await manager.activeScript?.id == saved.id)
        #expect(try await manager.script(id: saved.id) == script("A"))
    }
    let late = Task { try await manager.update(id: saved.id, from: .online(url)) }
    try await until { f.transfers.entries.count == 7 }
    try await manager.disable()
    try await manager.enable(id: saved.id)
    f.transfers.reply(6, Data(script("B").utf8))
    await #expect(throws: SourceHostError.superseded) { try await late.value }
    #expect(try await manager.script(id: saved.id) == script("A"))
    let removed = Task { try await manager.update(id: saved.id, from: .online(url)) }
    try await until { f.transfers.entries.count == 8 }
    try await manager.remove(ids: [saved.id])
    f.transfers.reply(7, Data(script("B").utf8))
    await #expect(throws: SourceHostError.superseded) { try await removed.value }
    #expect(await manager.scripts.isEmpty)
}

@Test("原子替换失败保留磁盘、内存、当前授权与缓存，逆序批量删除重试后才卸载")
func lifecycleAtomicCommit() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    let b = try await manager.importScript(f.input(script("B")))
    let c = try await manager.importScript(f.input(script("C")))
    try await manager.enable(id: a.id)
    let prior = try Data(contentsOf: f.file)
    let original = await manager.scripts
    let result = try await fetch(manager)
    let ids = [b.id, a.id]
    for code in [POSIXErrorCode.ENOSPC, .EACCES] {
        f.failure.withLock { $0 = code }
        await #expect(throws: POSIXError(code)) { try await manager.importScript(f.input(script("D"))) }
        await #expect(throws: POSIXError(code)) { try await manager.update(id: a.id, from: f.input(script("D"))) }
        await #expect(throws: POSIXError(code)) { try await manager.enable(id: b.id) }
        await #expect(throws: POSIXError(code)) { try await manager.remove(ids: ids) }
        #expect(try Data(contentsOf: f.file) == prior)
        #expect(try FileManager.default.contentsOfDirectory(atPath: f.directory.path) == ["user_api.json"])
        #expect(await manager.scripts == original)
        #expect(try f.persistedScripts() == original)
        #expect(await manager.consume(result) { _ in })
        #expect(try await fetch(manager).request.generation == result.request.generation)
        #expect(f.changes.withLock { $0.count } == 1)
        #expect(!f.replies.retired.withLock { $0.contains(result.request.generation) })
    }
    f.failure.withLock { $0 = nil }
    let remaining = try await manager.remove(ids: ids)
    #expect(ids == [b.id, a.id])
    #expect(remaining == [c])
    #expect(try f.persistedScripts() == [c])
    #expect(await manager.activeScript == nil)
    #expect(await manager.capabilities.isEmpty)
    #expect(f.replies.retired.withLock { $0.filter { $0 == result.request.generation }.count } == 1)
    #expect(f.changes.withLock { $0.last?.scriptIDs } == Set(ids))
    await #expect(throws: SourceStorageError.notFound) { try await manager.script(id: a.id) }
    await #expect(throws: SourceHostError.hostUnavailable) { try await fetch(manager) }
}

@Test("删除其他音源不改当前选择，已落盘删除遇到清理错误仍报告实际列表")
func lifecycleCleanup() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    let b = try await manager.importScript(f.input(script("B")))
    try await manager.enable(id: a.id)
    let first = try await fetch(manager)
    try await manager.remove(ids: [b.id])
    #expect(await manager.consume(first) { _ in })
    #expect(f.changes.withLock { $0.last?.scriptIDs } == [b.id])
    #expect(f.changes.withLock { $0.last?.selectionChanged } == false)
    f.replies.failUnload.withLock { $0 = true }
    #expect(try await manager.remove(ids: [a.id]).isEmpty)
    #expect(await manager.cleanupError == .hostUnavailable)
    #expect(try f.persistedScripts().isEmpty)
    #expect(await manager.activeScript == nil)
}

@Test("A 切 B 再回 A，旧成功与旧错误迟到均不能写缓存或起播")
func lifecycleSwitch() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    let b = try await manager.importScript(f.input(script("B", handler: "throw new Error('旧错误')")))
    try await manager.enable(id: a.id)
    let delivered = try await fetch(manager)
    let oldA = try await f.holdNext(1) { try await fetch(manager) }
    try await manager.enable(id: b.id)
    let oldB = try await f.holdNext(2) { try await fetch(manager) }
    try await manager.enable(id: a.id)
    for reply in f.replies.held.withLock({ $0.reversed() }) { reply() }
    let fresh = try await fetch(manager)
    let lateA = try await oldA.value
    let lateB = try await oldB.value
    #expect(lateA.request.generation < lateB.request.generation)
    #expect(lateB.request.generation < fresh.request.generation)
    #expect(lateA.request.scriptRevision == fresh.request.scriptRevision)
    #expect(lateA.outcome == .failure(code: .superseded))
    #expect(lateB.outcome == .failure(code: .superseded))
    let writes = OSAllocatedUnfairLock(initialState: [String]())
    for value in [delivered, lateA, lateB, fresh] {
        await manager.consume(value) { item in writes.withLock { $0.append(item.request.requestId) } }
    }
    #expect(writes.withLock { $0 } == [fresh.request.requestId])
    #expect(f.changes.withLock { $0.map(\.scriptIDs) } == [[a.id], [a.id, b.id], [a.id, b.id]])
}

@Test("同标识同版本换原文使三种旧结果全部失效，重开索引重新加载仍保留修订")
func lifecycleRevision() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let new: SourceScript
    let fresh: SourceResult
    do {
        let manager = try f.manager()
        let a = try await manager.importScript(f.input(script("A", handler: "if (action === 'lyric') return {lyric:'旧'}")))
        try await manager.enable(id: a.id)
        var old = [SourceResult]()
        for verb in SourceAction.allCases { old.append(try await fetch(manager, .local, verb)) }
        let pending = try await f.holdNext(1) { try await fetch(manager) }
        new = try await manager.update(id: a.id, from: f.input(script("A", handler: "return 'https://media.invalid/new'")))
        #expect(a.id == new.id && a.version == new.version && a.createdAt == new.createdAt)
        #expect(a.scriptRevision != new.scriptRevision)
        f.replies.held.withLock { $0.first }?()
        #expect(try await pending.value.outcome == .failure(code: .superseded))
        fresh = try await fetch(manager)
        #expect(fresh.outcome == .musicUrl(url: "https://media.invalid/new"))
        #expect(fresh.request.scriptRevision == new.scriptRevision)
        for item in old {
            #expect(item.request.generation < fresh.request.generation)
            #expect(await manager.consume(item) { _ in Issue.record("不应写入旧结果") } == false)
        }
        #expect(f.changes.withLock { $0.last?.generation } == fresh.request.generation)
    }
    let reopened = try f.manager()
    #expect(await reopened.activeScript == nil)
    #expect(await reopened.scripts == [new])
    try await reopened.restore()
    let restored = try await fetch(reopened)
    #expect(restored.request.scriptRevision == fresh.request.scriptRevision)
    #expect(restored.request.generation > fresh.request.generation)
    #expect(await reopened.consume(fresh) { _ in Issue.record("旧管理器回包") } == false)
}

@Test("停用与删除撤回在途 HTTP，迟到回调无法污染新会话", arguments: [false, true])
func lifecycleRevoke(remove: Bool) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A", handler: """
        await Promise.resolve()
        return new Promise(resolve => lx.request('https://example.invalid/', {}, (_,__,body) => resolve(body)))
        """)))
    try await manager.enable(id: a.id)
    let pending = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 1 }
    if remove { try await manager.remove(ids: [a.id]) }
    else { try await manager.disable() }
    #expect(f.transfers.entries[0].cancelled)
    #expect(await manager.activeScript == nil)
    #expect(await manager.scripts.allSatisfy { !$0.enabled })
    #expect(try f.persistedScripts().allSatisfy { !$0.enabled })
    let b = try await manager.importScript(f.input(script("B")))
    try await manager.enable(id: b.id)
    f.transfers.reply(0, Data("https://example.invalid/late".utf8))
    let late = try await pending.value
    #expect(late.outcome == .failure(code: .superseded))
    #expect(await manager.consume(late) { _ in Issue.record("旧请求起播") } == false)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/B"))
}

@Test("异步初始化未完成时换代，旧失败不能清空新能力，错误声明不启用")
func lifecycleInitRace() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input("""
        /** 旧脚本 */
        lx.request('https://example.invalid/', {}, () => lx.send('inited',null))
        """))
    let b = try await manager.importScript(f.input(script("B")))
    let old = Task { try await manager.enable(id: a.id) }
    try await until { f.transfers.entries.count == 1 }
    try await manager.enable(id: b.id)
    f.transfers.reply(0, Data())
    await #expect(throws: SourceHostError.superseded) { try await old.value }
    #expect(await manager.activeScript?.id == b.id)
    let invalid = try await manager.importScript(f.input("/** 无效 */ lx.send('inited',{})"))
    await #expect(throws: SourceHostError.scriptException) { try await manager.enable(id: invalid.id) }
    #expect(await manager.activeScript == nil)
    #expect(await manager.capabilities.isEmpty)
    try await manager.enable(id: b.id)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/B"))
}

@Test("默认取源 20000 毫秒，缩短期限触发超时，主动取消只影响指定请求")
func lifecycleTimeout() async throws {
    #expect(SourceManager.requestTimeoutMs == 20_000)
    #expect(SourceManager.requestTimeoutMs == HostCommand.defaultTimeout)
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager(timeout: 400)
    let a = try await manager.importScript(f.input(script("A", handler: """
        if (source === 'kw') return new Promise(resolve => lx.request('https://example.invalid/', {}, resolve))
        """)))
    try await manager.enable(id: a.id)
    let pending = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 1 }
    let concurrent = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 2 }
    pending.cancel()
    #expect(try await pending.value.outcome == .cancelled)
    #expect(f.transfers.entries[0].cancelled && !f.transfers.entries[1].cancelled)
    #expect(try await fetch(manager, .kg).outcome == .musicUrl(url: "https://media.invalid/A"))
    #expect(try await concurrent.value.outcome == .failure(code: .timeout))
    try await until { f.transfers.entries[1].cancelled }
    #expect(try await fetch(manager, .kg).outcome == .musicUrl(url: "https://media.invalid/A"))
}

@Test("初始化期间取源只等待发起时的实例，切走后不能用新音源完成旧请求", arguments: [false, true])
func lifecycleWait(switchAway: Bool) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let source = """
        /** 异步初始化 */
        lx.on('request',()=> 'https://media.invalid/A')
        lx.request('https://example.invalid/', {}, () => {
          lx.send('inited',{sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}})
        })
        """
    let a = try await manager.importScript(f.input(source))
    let b = try await manager.importScript(f.input(script("B")))
    let loading = Task { try await manager.enable(id: a.id) }
    try await until { f.transfers.entries.count == 1 }
    let release = Task {
        try await Task.sleep(for: .milliseconds(50))
        if switchAway {
            try await manager.enable(id: b.id)
        } else {
            f.transfers.reply(0, Data())
            try await until { f.transfers.entries.count == 2 }
            f.transfers.reply(1, Data())
        }
    }
    let result = try await fetch(manager)
    try await release.value
    #expect(result.request.scriptId == a.id)
    if switchAway {
        await #expect(throws: SourceHostError.superseded) { try await loading.value }
        #expect(result.outcome == .failure(code: .superseded))
        #expect(await manager.activeScript?.id == b.id)
    } else {
        try await loading.value
        #expect(result.outcome == .musicUrl(url: "https://media.invalid/A"))
    }
}

@Test("元数据按码元截断，初始化和提醒只允许一次，后注册的处理器覆盖前者")
func lifecycleProtocol() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let raw = """
        /**
         * @name 首次
         * @name \(String(repeating: "音", count: 25))
         * @description \(String(repeating: "词", count: 37))
         * @version  1.0
         */
        const {on,send,EVENT_NAMES} = lx
        let repeated = false, alerted = false
        on('request', () => 'https://example.invalid/old')
        on('request', () => {
          if (!repeated || !alerted || !Object.isFrozen(lx) || lx.currentScriptInfo.version !== '1.0' ||
              !lx.currentScriptInfo.name.endsWith('...') || 'origin' in lx.currentScriptInfo) throw 1
          return 'https://example.invalid/new'
        })
        send('updateAlert',{log:'更新',updateUrl:'https://example.invalid/'})
        send('updateAlert',{}).catch(e => { alerted = e.message === 'The update alert can only be called once.' })
        send(EVENT_NAMES.inited, {sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}})
        send('inited',{}).catch(e => { repeated = e.message === 'Script is inited' })
        """.replacingOccurrences(of: "\n", with: "\r\n")
    let a = try await manager.importScript(f.input(raw))
    #expect(a.name == String(repeating: "音", count: 24) + "...")
    #expect(a.description == String(repeating: "词", count: 36) + "...")
    try await manager.enable(id: a.id)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://example.invalid/new"))
    #expect(await manager.updateAlert?.updateUrl == "https://example.invalid/")
    #expect(try await manager.script(id: a.id).utf8.elementsEqual(raw.utf8))
}

@Test("更新校验失败保留整份索引、会话和缓存，重开后仍能恢复旧脚本", arguments: [
    SourceHostError.syntaxError, .scriptException, .timeout
])
func lifecycleRejectedUpdate(reason: SourceHostError) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let original: SourceScript
    do {
        let manager = try f.manager(timeout: 500)
        let a = try await manager.importScript(f.input(script("A")))
        try await manager.enable(id: a.id)
        try await manager.setAllowShowUpdateAlert(false, id: a.id)
        original = try #require(await manager.activeScript)
        let saved = try Data(contentsOf: f.file)
        let result = try await fetch(manager)
        let body: String
        switch reason {
        case .syntaxError: body = "const = ;"
        case .scriptException: body = "lx.send('inited', null)"
        case .timeout: body = "void 0"
        default:
            Issue.record("未定义的失败用例")
            return
        }
        let input = try f.input("/** 候选 */\n" + body)
        await #expect(throws: reason) { try await manager.update(id: a.id, from: input) }
        #expect(try Data(contentsOf: f.file) == saved)
        #expect(await manager.activeScript == original)
        #expect(await manager.consume(result) { _ in })
        #expect(try await fetch(manager).request.generation == result.request.generation)
        #expect(f.changes.withLock { $0.count } == 1)
    }
    let reopened = try f.manager()
    #expect(await reopened.scripts == [original])
    #expect(try await reopened.script(id: original.id) == script("A"))
    try await reopened.restore()
    #expect(try await fetch(reopened).outcome == .musicUrl(url: "https://media.invalid/A"))
}

@Test("导入及未启用更新只校验语法，不运行顶层代码")
func lifecycleSyntaxOnly() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let invalid = try f.input("/** 有头部 */ const = ;")
    await #expect(throws: SourceHostError.syntaxError) { try await manager.importScript(invalid) }
    #expect(!FileManager.default.fileExists(atPath: f.file.path))
    let a = try await manager.importScript(f.input(script("A")))
    let b = try await manager.importScript(f.input(script("B")))
    try await manager.enable(id: a.id)
    let prior = try Data(contentsOf: f.file)
    await #expect(throws: SourceHostError.syntaxError) { try await manager.update(id: b.id, from: invalid) }
    #expect(try Data(contentsOf: f.file) == prior)
    let unevaluated = "/** 仅解析 */ throw new Error('仅在启用时抛出')"
    try await manager.update(id: b.id, from: f.input(unevaluated))
    #expect(try await manager.script(id: b.id) == unevaluated)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/A"))
    await #expect(throws: SourceHostError.scriptException) { try await manager.enable(id: b.id) }
}

@Test("校验期间保留旧会话，切换或新更新撤回候选，迟到结果不能覆盖", arguments: [false, true])
func lifecycleCandidateRace(switchAway: Bool) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    let b = try await manager.importScript(f.input(script("B")))
    try await manager.enable(id: a.id)
    let pending = Task {
        try await manager.update(id: a.id, from: f.input("""
            /** 待校验 */
            lx.request('https://example.invalid/', {}, () => lx.send('inited',{sources:{}}))
            """))
    }
    try await until { f.transfers.entries.count == 1 }
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/A"))
    if switchAway { try await manager.enable(id: b.id) }
    else { try await manager.update(id: a.id, from: f.input(script("C"))) }
    #expect(f.transfers.entries[0].cancelled)
    let saved = try Data(contentsOf: f.file)
    f.transfers.reply(0, Data())
    await #expect(throws: SourceHostError.superseded) { try await pending.value }
    #expect(try Data(contentsOf: f.file) == saved)
    #expect(try await manager.script(id: a.id) == script(switchAway ? "A" : "C"))
    let expected = switchAway ? "B" : "C"
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/" + expected))
}

@Test("候选初始化只运行一次，提交时保留并发导入和提醒设置")
func lifecycleCandidateMerge() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    try await manager.enable(id: a.id)
    let pending = Task {
        try await manager.update(id: a.id, from: f.input("""
            /** 新脚本 */
            lx.request('https://example.invalid/', {}, () => lx.send('inited',{sources:{}}))
            """))
    }
    try await until { f.transfers.entries.count == 1 }
    let b = try await manager.importScript(f.input(script("B")))
    try await manager.setAllowShowUpdateAlert(false, id: a.id)
    f.transfers.reply(0, Data())
    let updated = try await pending.value
    #expect(!updated.allowShowUpdateAlert)
    #expect(f.transfers.entries.count == 1)
    #expect(try f.persistedScripts() == [updated, b])
    #expect(await manager.activeScript == updated)
}

@Test("目录租约阻止第二个管理器、独立描述符和旧快照覆盖，释放后允许接管")
func lifecycleExclusiveDirectory() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let first: SourceResult
    let id: String
    do {
        let manager = try f.manager()
        let a = try await manager.importScript(f.input(script("A")))
        id = a.id
        let b = try await manager.importScript(f.input(script("B")))
        try await manager.enable(id: id)
        first = try await fetch(manager)
        #expect(throws: SourceStorageError.directoryInUse) { try f.manager() }
        let fd = open(f.directory.path, O_RDONLY | O_DIRECTORY)
        try #require(fd >= 0)
        defer { close(fd) }
        let locked = flock(fd, LOCK_EX | LOCK_NB)
        let code = errno
        #expect(locked == -1 && code == EWOULDBLOCK)
        try await manager.remove(ids: [b.id])
        #expect(throws: SourceStorageError.directoryInUse) { try f.manager() }
        #expect(await manager.consume(first) { _ in })
        #expect(try await fetch(manager).request.generation == first.request.generation)
    }
    let next = try f.manager()
    #expect(await next.scripts.map(\.id) == [id])
    try await next.restore()
    #expect(await next.consume(first) { _ in Issue.record("旧实例结果") } == false)
    #expect(try await fetch(next).outcome == .musicUrl(url: "https://media.invalid/A"))
}

@Test("不同目录也不能重复接管共享宿主，失败释放租约，独立宿主可并存")
func lifecycleExclusiveHost() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let g = try Fixture()
    defer { try? g.clean() }
    do {
        let first = try SourceManager(directory: f.directory)
        #expect(throws: SourceStorageError.directoryInUse) { try SourceManager(directory: f.directory) }
        #expect(throws: SourceStorageError.hostInUse) { try SourceManager(directory: g.directory) }
        #expect(throws: SourceStorageError.hostInUse) { try SourceManager(directory: g.directory) }
        let independent = try g.manager()
        let a = try await independent.importScript(g.input(script("独立")))
        try await independent.enable(id: a.id)
        #expect(await first.scripts.isEmpty)
        #expect(await independent.activeScript?.id == a.id)
    }
    #expect(try await SourceManager(directory: g.directory).scripts.count == 1)
}

@Test("存储目录拒绝其他用户可写权限，写入途中放宽权限也不提交")
func lifecycleDirectoryPermissions() throws {
    let f = try Fixture()
    defer { try? f.clean() }
    try FileManager.default.createDirectory(at: f.directory, withIntermediateDirectories: false)
    try #require(chmod(f.directory.path, 0o770) == 0)
    #expect(throws: SourceStorageError.unsafeDirectory) { try f.manager() }
    try #require(chmod(f.directory.path, 0o700) == 0)
    let storage = try SourceStorage(directory: f.directory) {
        try #require(chmod(f.directory.path, 0o707) == 0)
    }
    #expect(throws: SourceStorageError.unsafeDirectory) { try storage.save(SourceIndex()) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: f.directory.path).isEmpty)
}

@Test("拒绝被替换为符号链接或其他普通文件的临时路径", arguments: [false, true])
func lifecycleTemporaryIdentity(symlink: Bool) throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let storage = try SourceStorage(directory: f.directory) {
        let files = try FileManager.default.contentsOfDirectory(at: f.directory, includingPropertiesForKeys: nil)
        let temporary = try #require(files.first { $0.pathExtension == "tmp" })
        try FileManager.default.removeItem(at: temporary)
        if symlink { try FileManager.default.createSymbolicLink(at: temporary, withDestinationURL: f.file) }
        else { try Data("替换文件".utf8).write(to: temporary) }
    }
    let prior = Data(#"{"userApis":[]}"#.utf8)
    try prior.write(to: f.file)
    #expect(throws: SourceStorageError.temporaryFileChanged) { try storage.save(SourceIndex()) }
    #expect(try Data(contentsOf: f.file) == prior)
    #expect(try storage.load().userApis.isEmpty)
}

@Test("旧压缩流解压后以 gz_ 开头，修改提醒并重开保留原文和修订")
func lifecycleCompressedPrefix() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    try FileManager.default.createDirectory(at: f.directory, withIntermediateDirectories: false)
    let raw = "gz_value = 1;\r\n"
    let encoded = "gz_" + (try compressScript(Data(raw.utf8))).base64EncodedString()
    try JSONSerialization.data(withJSONObject: [
        "userApis": [["id":"A", "version":"1", "script":encoded]]
    ]).write(to: f.file)
    let revision: String
    do {
        let manager = try f.manager()
        #expect(try await manager.script(id: "A") == raw)
        revision = try #require(await manager.scripts.first?.scriptRevision)
        try await manager.setAllowShowUpdateAlert(true, id: "A")
    }
    let reopened = try f.manager()
    #expect(try await reopened.script(id: "A").utf8.elementsEqual(raw.utf8))
    #expect(await reopened.scripts.first?.scriptRevision == revision)
    #expect(await reopened.scripts.first?.allowShowUpdateAlert == true)
}

@Test("托管初始化前异步异常立即拒绝，后续 inited 不能补救", arguments: [
    "setTimeout(() => { throw 1 }, 0)",
    "queueMicrotask(() => { throw 2 })",
    "Promise.resolve().then(() => { throw 6 })",
    "setTimeout(async () => { await 0; throw 3 }, 0)",
    "lx.request('http://127.1/', {}, () => { throw 4 })",
    "lx.request('https://example.invalid/', {}, async () => { await 0; throw 5 })"
])
func lifecycleAsyncInitError(body: String) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager(timeout: 1500)
    let a = try await manager.importScript(f.input("""
        /** 异常 */
        \(body)
        setTimeout(() => lx.send('inited', {sources:{}}), 200)
        """))
    let pending = Task { try await manager.enable(id: a.id) }
    if body.contains("example.invalid") {
        try await until { f.transfers.entries.count == 1 }
        f.transfers.reply(0, Data())
    }
    await #expect(throws: SourceHostError.scriptException) { try await pending.value }
    #expect(await manager.activeScript == nil)
    #expect(await manager.capabilities.isEmpty)
}

@Test("脚本自行处理的拒绝和已初始化后的回调异常不改变就绪状态")
func lifecycleHandledRejection() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input("""
        /** 捕获拒绝 */
        lx.on('request', () => 'https://media.invalid/A')
        Promise.resolve().then(() => { throw 1 }).catch(() => {
          setTimeout(() => {
            lx.send('inited', {sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}})
            throw 2
          }, 0)
        })
        """))
    try await manager.enable(id: a.id)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/A"))
}

private let waitingCandidate = """
    /** B */
    lx.request('https://example.invalid/init', {}, () => lx.send('inited', {sources:{}}))
    """

private func enableWaitingSource(_ f: Fixture, _ manager: SourceManager) async throws -> String {
    let a = try await manager.importScript(f.input(script("A", handler: """
        if (source === 'kw') await new Promise(resolve => lx.request('https://example.invalid/A', {}, resolve))
        """)))
    try await manager.enable(id: a.id)
    return a.id
}

@Test("共享 PID 下候选超时、主动取消或被新候选取代，当前请求及连接保持可用", arguments: ["timeout", "cancel", "replace"])
func lifecycleSharedCandidate(reason: String) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager(timeout: reason == "timeout" ? 800 : 3000)
    let id = try await enableWaitingSource(f, manager)
    let b = Task { try await manager.update(id: id, from: f.input(waitingCandidate)) }
    try await until { f.transfers.entries.count == 1 }
    #expect(f.replies.process.connections == 2)
    // 两个 VM 使用相同的超时预算，错开请求起点，让 A 的截止时间晚于 B。
    if reason == "timeout" { try await Task.sleep(for: .milliseconds(350)) }
    let a = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 2 }
    if reason == "replace" {
        let invalid = try f.input("/** C */ lx.send('inited', null)")
        await #expect(throws: SourceHostError.scriptException) { try await manager.update(id: id, from: invalid) }
        await #expect(throws: SourceHostError.superseded) { try await b.value }
    } else if reason == "cancel" {
        b.cancel()
        await #expect(throws: SourceHostError.cancelled) { try await b.value }
    } else {
        await #expect(throws: SourceHostError.timeout) { try await b.value }
    }
    #expect(f.transfers.entries[0].cancelled && !f.transfers.entries[1].cancelled)
    f.transfers.reply(1, Data())
    #expect(try await a.value.outcome == .musicUrl(url: "https://media.invalid/A"))
    #expect(f.replies.process.kills == 0)
    #expect(f.replies.process.connections == 2)
    #expect(f.replies.cancellations.withLock { $0.count } == 1)
    #expect(await manager.activeScript?.name == "A")
}

@Test("共享 PID 的交接等待旧 VM 确认后才开放新能力，丢失确认仍强杀并恢复", arguments: [false, true])
func lifecycleSharedHandoff(drop: Bool) async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let id = try await enableWaitingSource(f, manager)
    let generation = try #require(await manager.activeGeneration)
    let a = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 1 }
    f.replies.holdCancel.withLock { $0 = true }
    let b = Task { try await manager.update(id: id, from: f.input(script("B"))) }
    try await until { f.replies.acknowledgements.withLock { !$0.isEmpty } }
    #expect(f.replies.process.connections == 2)
    #expect(f.replies.retired.withLock { $0.isEmpty })
    #expect(await manager.activeScript == nil)
    #expect(f.transfers.entries[0].cancelled)
    #expect(f.replies.cancellations.withLock { $0 } == [generation])
    #expect(try await a.value.outcome == .failure(code: .superseded))
    let ack = f.replies.acknowledgements.withLock { $0.removeFirst() }
    if !drop { ack() }
    let updated = try await b.value
    if drop { ack() }
    #expect(f.replies.process.kills == (drop ? 1 : 0))
    #expect(f.replies.retired.withLock { $0 } == (drop ? [] : [generation]))
    #expect(await manager.cleanupError == (drop ? .hostUnavailable : nil))
    #expect(await manager.activeScript == updated)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/B"))
    #expect(f.replies.process.connections == (drop ? 1 : 2))
}

@Test("早发慢下载不能抢占后发已进入初始化的更新")
func lifecycleOnlineOrder() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input(script("A")))
    try await manager.enable(id: a.id)
    let u1 = Task { try await manager.update(id: a.id, from: .online("https://example.invalid/U1")) }
    try await until { f.transfers.entries.count == 1 }
    let u2 = Task { try await manager.update(id: a.id, from: .online("https://example.invalid/U2")) }
    try await until { f.transfers.entries.count == 2 }
    f.transfers.reply(1, Data(waitingCandidate.utf8))
    try await until { f.transfers.entries.count == 3 }
    f.transfers.reply(0, Data(script("U1").utf8))
    await #expect(throws: SourceHostError.superseded) { try await u1.value }
    #expect(!f.transfers.entries[2].cancelled)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/A"))
    f.transfers.reply(2, Data())
    let updated = try await u2.value
    #expect(try await manager.script(id: a.id) == waitingCandidate)
    #expect(try f.persistedScripts() == [updated])
    #expect(f.changes.withLock { $0.count } == 2)
}

@Test("同轮 Promise 先抛错、微任务随后 inited，按宿主观测顺序裁决")
func lifecycleSameTurnRejection() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let a = try await manager.importScript(f.input("""
        /** 同轮微任务 */
        lx.on('request', () => 'https://media.invalid/A')
        Promise.resolve().then(() => { throw new Error('先抛错') })
        queueMicrotask(() => lx.send('inited', {sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}}))
        """))
    try await manager.enable(id: a.id)
    #expect(try await fetch(manager).outcome == .musicUrl(url: "https://media.invalid/A"))
}

@Test("私有拒绝回调符号缺失时托管 VM 在运行脚本前安全失败")
func lifecycleMissingRejectionCallback() async throws {
    let engine = SourceHostEngine(rejectionInstaller: nil)
    let entry = try StoredScript(data: Data(script("A").utf8), origin: "本地", replacing: nil)
    #expect(engine.perform(.loadScript(generation: 1, scriptId: entry.metadata.id,
                                       source: entry.script, info: entry.metadata.info)) == .done)
    let outcome: HostResult = await withCheckedContinuation { continuation in
        engine.startIsolated(.evaluate(generation: 1, requestId: "init", expressionOrAction: "null", timeout: 1500)) {
            continuation.resume(returning: $0)
        }
    }
    #expect(outcome == .failure(.hostUnavailable))
    #expect(engine.perform(.loadScript(generation: 2, scriptId: "plain", source: "let x = 1")) == .done)
}

private func setDirectoryACL(_ url: URL, _ permission: String) throws {
    let text = "!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:everyone:12:allow:\(permission)\n"
    let acl = try #require(acl_from_text(text))
    defer { acl_free(UnsafeMutableRawPointer(acl)) }
    try #require(acl_set_file(url.path, ACL_TYPE_EXTENDED, acl) == 0)
}

@Test("0700 目录的扩展 ACL 在打开、写入和替换前均受检查，允许只读条目")
func lifecycleDirectoryACL() throws {
    let f = try Fixture()
    defer { try? f.clean() }
    try FileManager.default.createDirectory(at: f.directory, withIntermediateDirectories: false)
    try #require(chmod(f.directory.path, 0o700) == 0)
    try setDirectoryACL(f.directory, "write")
    #expect(throws: SourceStorageError.unsafeDirectory) { try f.manager() }
    try setDirectoryACL(f.directory, "read")
    let changeDuringWrite = OSAllocatedUnfairLock(initialState: false)
    let storage = try SourceStorage(directory: f.directory) {
        if changeDuringWrite.withLock({ $0 }) { try setDirectoryACL(f.directory, "delete_child") }
    }
    try storage.save(SourceIndex())
    let saved = try Data(contentsOf: f.file)
    var next = SourceIndex()
    next.generation = 1
    try setDirectoryACL(f.directory, "writesecurity")
    #expect(throws: SourceStorageError.unsafeDirectory) { try storage.save(next) }
    try setDirectoryACL(f.directory, "read")
    changeDuringWrite.withLock { $0 = true }
    #expect(throws: SourceStorageError.unsafeDirectory) { try storage.save(next) }
    #expect(try Data(contentsOf: f.file) == saved)
    #expect(try FileManager.default.contentsOfDirectory(atPath: f.directory.path) == ["user_api.json"])
}

@Test("候选清理回执被延迟时，停用仍立即撤销当前脚本的 HTTP 授权")
func lifecycleRevokeActiveBeforeStandbyAck() async throws {
    let f = try Fixture()
    defer { try? f.clean() }
    let manager = try f.manager()
    let id = try await enableWaitingSource(f, manager)
    let b = Task { try await manager.update(id: id, from: f.input(waitingCandidate)) }
    try await until { f.transfers.entries.count == 1 }
    let a = Task { try await fetch(manager) }
    try await until { f.transfers.entries.count == 2 }
    f.replies.holdCancel.withLock { $0 = true }
    let disable = Task { try await manager.disable() }
    // 等待候选 B 的取消回执被扣住时，A 的在途 HTTP 必须已被立即撤销。
    try await until { f.replies.acknowledgements.withLock { !$0.isEmpty } }
    #expect(f.transfers.entries[0].cancelled)
    #expect(f.transfers.entries[1].cancelled)
    #expect(try await a.value.outcome == .failure(code: .superseded))
    await #expect(throws: SourceHostError.superseded) { try await b.value }
    let acks = f.replies.acknowledgements.withLock { let items = $0; $0.removeAll(); return items }
    for ack in acks { ack() }
    try await disable.value
    #expect(await manager.activeScript == nil)
}

@Test("C06 tx 搜索独立于用户全局对象及代次，限制双向字节，异常后可再调用")
func c06PlatformSDK() async throws {
    let executor = Transfers(), replies = Replies()
    let host = SourceHostSession { TestConnection(executor, replies, disconnect: $0) }
    let url = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appending(path: "Tests/Compatibility/PlatformSDK/golden-fixtures.json")
    let golden = try LegacyJSON(Data(contentsOf: url))
    guard case .array(let inputs) = golden["input"]?.value, case .array(let outputs) = golden["output"]?.value
    else { throw SourceHostError.invalidRequest }
    let input = "[" + String(decoding: inputs[1].bytes, as: UTF8.self) + "]"
    let expected = try JSONSerialization.jsonObject(with: outputs[1].bytes)
    try await host.loadScript(generation: 8, scriptId: "a", source: "let n=17; JSON.parse = () => {throw Error()}")
    let command = HostCommand.platformSDK(inputJSON: input)
    #expect(command.generation == nil && command.requestId == nil)
    let data = try PropertyListEncoder().encode(command)
    #expect(try PropertyListDecoder().decode(HostCommand.self, from: data) == command)
    await #expect(throws: SourceHostError.expressionTooLarge) {
        try await host.platformSDK(inputJSON: String(repeating: "甲", count: HostCommand.platformLimit / 3 + 1))
    }
    await #expect(throws: SourceHostError.scriptException) {
        try await host.platformSDK(inputJSON: #"[{"kind":"search","body":{"code":1}}]"#)
    }
    let row = #"{"file":{"media_mid":"a"}}"#
    let rows = Array(repeating: row, count: 100).joined(separator: ",")
    let large = #"[{"kind":"search","body":{"code":0,"req":{"code":0,"data":{"body":{"song":{"list":[\#(rows)]}},"meta":{"sum":100}}}}}]"#
    await #expect(throws: SourceHostError.responseTooLarge) { try await host.platformSDK(inputJSON: large) }
    let result = try await host.platformSDK(inputJSON: input)
    let actual = try JSONSerialization.jsonObject(with: result.bytes)
    #expect(try JSONSerialization.data(withJSONObject: actual, options: .sortedKeys) ==
                JSONSerialization.data(withJSONObject: [expected], options: .sortedKeys))
    let check = try await host.evaluate(generation: 8, requestId: "current", expressionOrAction: "[n, typeof search]")
    #expect(check.bytes == Data(#"[17,"undefined"]"#.utf8))
    try await host.unloadScript(generation: 8)
    #expect(try await host.platformSDK(inputJSON: input) == result)
    #expect(executor.entries.isEmpty)
}

@Test("F01 平台桥接走独立宿主命令，验证 QRC 非标准解密并与用户脚本代次隔离")
func f01PlatformBridge() async throws {
    let executor = Transfers(), replies = Replies()
    let host = SourceHostSession { TestConnection(executor, replies, disconnect: $0) }
    let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appending(path: "Tests/Compatibility/PlatformSDK")
    let f01 = try LegacyJSON(Data(contentsOf: root.appending(path: "f01-golden-fixtures.json")))
    guard case .string(let cipher) = f01["input"]?["tx"]?["hex"]?.value,
          case .string(let expectedPacked) = f01["output"]?["tx"]?["packed"]?.value,
          case .string(let expectedXML) = f01["output"]?["tx"]?["xml"]?.value else {
        throw SourceHostError.invalidRequest
    }
    try await host.loadScript(generation: 9, scriptId: "u", source: "let marker = 42; JSON.parse = () => { throw Error('polluted') }")
    let payload = try JSONSerialization.data(withJSONObject: ["lyric": cipher, "includeBytes": true])
    let invocation = PlatformBridgeInvocation(platform: .tx, operation: "decodeQrc", payload: payload)
    let command = HostCommand.platformBridge(invocation)
    #expect(command.generation == nil && command.requestId == nil)
    let encoded = try PropertyListEncoder().encode(command)
    #expect(try PropertyListDecoder().decode(HostCommand.self, from: encoded) == command)

    let response = try await host.invoke(invocation)
    let decoded = try LegacyJSON(response)
    guard case .string(let actualPacked) = decoded["packed"]?.value,
          case .string(let actualXML) = decoded["xml"]?.value else {
        throw SourceHostError.invalidResponse
    }
    #expect(actualPacked == expectedPacked)
    #expect(actualXML == expectedXML)
    let probe = try await host.evaluate(generation: 9, requestId: "keep", expressionOrAction: "[marker, typeof decodeQrc]")
    #expect(probe.bytes == Data(#"[42,"undefined"]"#.utf8))
    try await host.unloadScript(generation: 9)
    #expect(try await host.invoke(invocation) == response)
    #expect(executor.entries.isEmpty)
}

@Test("F01 搜索结果转桥超过 1 MiB 时直连与宿主报相同的大小错误，下一次请求可用")
func f01PlatformBridgeOversizedInput() async throws {
    struct Response: PlatformHTTPTransport {
        let name: String
        func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
            let body = #"{"TOTAL":1,"abslist":[{"MUSICRID":"MUSIC_12","SONGNAME":"\#(name)","ARTIST":"test","N_MINFO":"level:h,bitrate:320,format:mp3,size:5Mb"}]}"#
            return .init(body: Data(body.utf8))
        }
    }
    let executor = Transfers(), replies = Replies()
    let host = SourceHostSession { TestConnection(executor, replies, disconnect: $0) }
    let large = Response(name: String(repeating: "x", count: 1024 * 1024))
    for bridge: any PlatformJSBridge in [PlatformJSEngine() as any PlatformJSBridge, host as any PlatformJSBridge] {
        let service = PlatformService(transport: large, bridge: bridge)
        await #expect(throws: PlatformError.responseTooLarge) {
            try await service.searchMusic(.kw, query: "test")
        }
        let healthy = PlatformService(transport: Response(name: "正常"), bridge: bridge)
        let result = try await healthy.searchMusic(.kw, query: "test")
        #expect(result.total == 1 && result.list.first?.name == "正常")
    }
    #expect(executor.entries.isEmpty)
}

@Test("F01 经宿主会话桥接保留 PlatformError 可诊断错误类型（如 missingField）")
func f01PlatformBridgeMissingField() async throws {
    let executor = Transfers(), replies = Replies()
    let host = SourceHostSession { TestConnection(executor, replies, disconnect: $0) }
    let badTrack = Data(#"[{"SONGNAME":"缺字段","ARTIST":"甲","MUSICRID":"MUSIC_1"}]"#.utf8)
    let invocation = PlatformBridgeInvocation(platform: .kw, operation: "tracks", payload: badTrack)
    do {
        _ = try await host.invoke(invocation)
        Issue.record("expected PlatformError.missingField")
    } catch let error as PlatformError {
        #expect(error == .missingField("N_MINFO"))
    }
}

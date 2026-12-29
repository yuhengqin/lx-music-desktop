import CryptoKit
import Foundation
import LXDomain
@_spi(HostCheck) import LXSource

public struct PlayerTrack: Sendable {
    public let title: String
    public let music: LegacyJSON
    public let target: ReleaseIdentity

    public init(title: String, music: LegacyJSON, quality: Quality?) throws {
        self.title = title
        self.music = music
        target = try ReleaseIdentity(musicInfo: music, quality: quality)
    }
}

public struct PlayerSourceChoice: Sendable, Equatable {
    public let id: String
    public let name: String
    public let declaredSources: [MusicSource]

    public init(id: String, name: String, declaredSources: [MusicSource] = []) {
        self.id = id
        self.name = name
        self.declaredSources = declaredSources
    }
}

public enum PlayerSourceMode: String, Sendable { case memory, xpc }

protocol PlayerSourceEditing: Sendable {
    func importFile(_ url: URL) async throws -> String
    func activate(_ id: String) async throws -> (PlayerSourceChoice, PlaybackSourceSession)
    func disable() async throws
}

extension SourceManager: PlayerSourceEditing {
    func importFile(_ url: URL) async throws -> String {
        do { return try await importScript(.local(url)).id }
        catch SourceStorageError.duplicate(let id) { return id }
    }

    func activate(_ id: String) async throws -> (PlayerSourceChoice, PlaybackSourceSession) {
        try await enable(id: id)
        guard let script = activeScript, script.id == id, let current = activeGeneration else {
            throw SourceHostError.hostUnavailable
        }
        let session = try PlaybackSourceSession(scriptId: id, scriptVersion: script.version,
            scriptRevision: script.scriptRevision, generation: current, accountScope: "validation")
        let declared = capabilities.keys.sorted { $0.rawValue < $1.rawValue }
        return (.init(id: id, name: script.name, declaredSources: declared), session)
    }
}

/// 主程序只识别冻结样本的摘要。内存替身不会解释、执行或接受任意脚本。
@MainActor
final class PlayerSource {
    static let fixtureRevision = "edf424cddc8142169d168208c4de56e811afb455c5eb21fa3ff3f8f04cc1f14d"
    private let directory: URL
    private let mode: PlayerSourceMode
    private let editor: (any PlayerSourceEditing)?
    private var manager: SourceManager?
    private var memoryScript: PlayerSourceChoice?
    private var available = true
    private(set) var selected: PlayerSourceChoice?
    private(set) var generation: UInt64 = 0
    private(set) var requests = 0
    private(set) var peerPID: Int32?

    init(directory: URL, mode: PlayerSourceMode, editor: (any PlayerSourceEditing)? = nil) {
        self.editor = editor
        self.directory = directory
        self.mode = mode
    }

    private func storage() throws -> SourceManager {
        if let manager { return manager }
        let instance = try SourceManager(directory: directory.appending(path: "Sources"))
        manager = instance
        return instance
    }

    func choices() async throws -> [PlayerSourceChoice] {
        if mode == .memory { return [memoryScript].compactMap { $0 } }
        return try await storage().scripts.map { .init(id: $0.id, name: $0.name) }
    }

    func add(_ url: URL) async throws -> String {
        if mode == .memory {
            let data = try PlayerFiles.read(url, limit: 1_048_576)
            guard SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == Self.fixtureRevision
            else { throw SourceStorageError.invalidScript }
            memoryScript = .init(id: "memory", name: "合成测试音源",
                                 declaredSources: [.kw, .kg, .tx, .wy, .mg, .local])
            return "memory"
        }
        try PlayerFiles.checkFile(url)
        return try await (editor ?? storage()).importFile(url)
    }

    func select(_ id: String?, isCurrent: () -> Bool) async throws -> PlaybackSourceSession {
        selected = nil
        let choice: PlayerSourceChoice?
        let session: PlaybackSourceSession
        if let id, mode == .xpc {
            let host = try editor ?? storage()
            (choice, session) = try await host.activate(id)
            // 选源独占编辑权限。在等待期间重新点歌或停止，撤销迟到的启用。
            guard isCurrent(), !Task.isCancelled else {
                try await host.disable()
                throw CancellationError()
            }
        } else {
            var current = generation
            if mode == .memory {
                current += 1
                if let id, memoryScript?.id != id { throw SourceStorageError.notFound }
            } else if let manager {
                try await manager.disable()
                if let error = await manager.cleanupError { throw error }
                current = await manager.generation
            }
            guard isCurrent(), !Task.isCancelled else { throw CancellationError() }
            choice = id == nil ? nil : memoryScript
            session = try PlaybackSourceSession(scriptId: id ?? "local", scriptVersion: id == nil ? nil : "1",
                scriptRevision: id == nil ? "local" : Self.fixtureRevision, generation: current, accountScope: "validation")
        }
        generation = session.generation
        selected = choice
        available = true
        return session
    }

    func resolve(_ request: SourceRequest, music: LegacyJSON) async throws -> SourceResult {
        guard selected?.id == request.scriptId, request.generation == generation else {
            throw SourceErrorCode.hostUnavailable
        }
        requests += 1
        if mode == .memory {
            guard available, let id = request.target.songId else { throw SourceErrorCode.hostUnavailable }
            return try SourceResult(request: request, outcome: .musicUrl(url: Self.address(id)), expiresAt: nil)
        }
        let manager = try storage()
        let result = try await manager.request(musicInfo: music, action: .musicUrl, quality: request.target.quality,
                                               accountScope: request.accountScope)
        // A06 自行分配 IPC 请求标识。除该标识外，完整核对归属再映射回交接请求。
        let actual = result.request
        guard actual.target == request.target, actual.action == request.action,
              actual.generation == request.generation, actual.scriptId == request.scriptId,
              actual.scriptRevision == request.scriptRevision, actual.scriptVersion == request.scriptVersion,
              actual.accountScope == request.accountScope else { throw SourceErrorCode.superseded }
        if case .musicUrl = result.outcome {
            guard await manager.consume(result, { _ in }) else { throw SourceErrorCode.superseded }
        }
        return try SourceResult(request: request, outcome: result.outcome, expiresAt: result.expiresAt)
    }

    static func address(_ id: RawID) -> String { "https://media.example.invalid/media.wav?id=" + id.value }

    func invokeSDKRoute2(inputJSON: String, peer: Int32) async throws -> Data {
        let platform = SourceHostSession.platform
        _ = try await platform.pingForProbe(expecting: peer)
        return try await platform.platformSDK(inputJSON: inputJSON).bytes
    }

    func interruptForProbe() async throws {
        guard selected != nil else { throw SourceHostError.hostUnavailable }
        if mode == .memory { available = false; return }
        let peer = try await SourceHostSession.shared.checkedPeer()
        peerPID = peer.pid
        try FileHandle.standardError.write(contentsOf: Data("LX_PLAYER_XPC_PID=\(peer.pid)\n".utf8))
        try await peer.terminate()
        guard try HostProcess.lookup(peer.pid) != peer else { throw SourceHostError.terminationFailed }
    }

    func shutdown() async throws {
        if let manager, let token = await manager.activeGeneration {
            try await SourceHostSession.shared.unloadScript(generation: token)
        }
        selected = nil
        manager = nil
    }
}

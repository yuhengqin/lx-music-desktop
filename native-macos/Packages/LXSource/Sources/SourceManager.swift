import Foundation
import LXDomain
import LXNetwork
import os

/// 失效范围覆盖三个动作。非当前脚本变更时，只清理该脚本的缓存。
public struct SourceInvalidation: Sendable, Equatable {
    public let generation: UInt64
    public let scriptIDs: Set<String>
    public let selectionChanged: Bool
}

public enum SourceImport: Sendable {
    case local(URL)
    case online(String)
}

// 目录锁随描述符释放。这里还覆盖同一存储对象被重复注入，以及跨目录共用会话。
private final class ManagerLease: Sendable {
    private static let owners = OSAllocatedUnfairLock(initialState: [SourceStorage.DirectoryID: ObjectIdentifier]())
    private let directory: SourceStorage.DirectoryID

    init(storage: SourceStorage, host: SourceHostSession) throws {
        try Self.owners.withLock { owners in
            guard owners[storage.id] == nil else { throw SourceStorageError.directoryInUse }
            let session = ObjectIdentifier(host)
            guard !owners.values.contains(session) else { throw SourceStorageError.hostInUse }
            owners[storage.id] = session
        }
        directory = storage.id
    }

    deinit { Self.owners.withLock { $0[directory] = nil } }
}

/// 每个独立数据目录由一个管理器独占。启动时只读索引，显式调用 restore 才执行已启用脚本。
public actor SourceManager {
    public static let requestTimeoutMs = HostCommand.defaultTimeout
    private let storage: SourceStorage
    private let lease: ManagerLease
    private var host: SourceHostSession
    private var standby: SourceHostSession
    private var candidateGeneration: UInt64?
    private struct Update {
        let id: String
        let sequence: UInt64
        let generation: UInt64
    }
    private var updateSequence: UInt64 = 0
    private var requestSequence: UInt64 = 0
    private var latestUpdate: [String: UInt64] = [:]
    private let download: SourceDownload
    private let timeout: Int
    private let invalidate: @Sendable (SourceInvalidation) -> Void
    private var index: SourceIndex
    private var sessionGeneration: UInt64?
    private var actions: SourceActions?
    private var initializing = false
    private var waiters: [String: AsyncStream<Void>.Continuation] = [:]
    public private(set) var cleanupError: SourceHostError?
    // 同一进程内即使重新打开另一份索引，也不复用共享宿主已发出的代次。
    private static let counter = OSAllocatedUnfairLock(initialState: UInt64(0))

    public init(directory: URL, invalidate: @escaping @Sendable (SourceInvalidation) -> Void = { _ in }) throws {
        try self.init(storage: SourceStorage(directory: directory), host: .shared,
                      download: SourceDownload(executor: SourceHostSession.client), invalidate: invalidate)
    }

    init(storage: SourceStorage, host: SourceHostSession, download: SourceDownload,
         timeout: Int = SourceManager.requestTimeoutMs,
         invalidate: @escaping @Sendable (SourceInvalidation) -> Void = { _ in }) throws {
        guard (1...HostCommand.defaultTimeout).contains(timeout) else { throw SourceHostError.invalidRequest }
        lease = try ManagerLease(storage: storage, host: host)
        self.storage = storage
        standby = host.candidateSession()
        self.host = host
        self.download = download
        self.timeout = timeout
        self.invalidate = invalidate
        index = try storage.load()
    }

    public var scripts: [SourceScript] { index.userApis.map(\.metadata) }
    public var generation: UInt64 { index.generation }
    public var activeScript: SourceScript? { actions == nil ? nil : index.selected?.metadata }
    public var activeGeneration: UInt64? { actions == nil ? nil : sessionGeneration }
    public var capabilities: [MusicSource: SourceCapability] { actions?.capabilities ?? [:] }
    public var updateAlert: SourceUpdateAlert? {
        activeScript?.allowShowUpdateAlert == true ? actions?.alert : nil
    }

    public func script(id: String) throws -> String {
        guard let record = index.userApis.first(where: { $0.metadata.id == id }) else { throw SourceStorageError.notFound }
        return record.script
    }

    @discardableResult
    public func importScript(_ input: SourceImport) async throws -> SourceScript {
        try await save(input, replacing: nil)
    }

    @discardableResult
    public func update(id: String, from input: SourceImport) async throws -> SourceScript {
        guard index.userApis.contains(where: { $0.metadata.id == id }) else { throw SourceStorageError.notFound }
        guard updateSequence < UInt64.max else { throw SourceStorageError.invalidIndex }
        updateSequence += 1
        let update = Update(id: id, sequence: updateSequence, generation: index.generation)
        latestUpdate[id] = update.sequence
        defer { if latestUpdate[id] == update.sequence { latestUpdate[id] = nil } }
        return try await save(input, replacing: update)
    }

    private func checkCurrent(_ update: Update?) throws {
        guard let update else { return }
        guard latestUpdate[update.id] == update.sequence, index.generation == update.generation
        else { throw SourceHostError.superseded }
    }

    private func save(_ input: SourceImport, replacing update: Update?) async throws -> SourceScript {
        let id = update?.id
        let data: Data
        let origin: String
        switch input {
        case .local(let file):
            data = try SourceStorage.local(file)
            origin = file.path
        case .online(let url):
            data = try await download.fetch(url)
            origin = url
        }
        try Task.checkCancellation()
        // 下载返回顺序不能决定谁可以占用候选连接。
        try checkCurrent(update)
        let position = index.userApis.firstIndex { $0.metadata.id == id }
        let old = position.map { index.userApis[$0].metadata }
        var entry = try StoredScript(data: data, origin: origin, replacing: old)
        try checkDuplicate(entry)
        let token = try entry.metadata.enabled ? nextGeneration() : nil
        do {
            let candidate: (generation: UInt64, actions: SourceActions)?
            if let token {
                candidateGeneration = token
                let allowed = try await initialize(entry, on: standby, generation: token, update: update)
                guard candidateGeneration == token else { throw SourceHostError.superseded }
                candidate = (token, allowed)
            } else {
                // 未启用时只解析语法，避免导入触发脚本顶层副作用。
                try await host.checkSyntax(entry.script)
                candidate = nil
            }
            try Task.checkCancellation()
            try checkCurrent(update)
            // 导入和提醒开关不换代。基于最新快照合并，并重新检查校验期间导入的重复项。
            try checkDuplicate(entry)
            var next = index
            if let position, let id {
                entry.metadata.allowShowUpdateAlert = next.userApis[position].metadata.allowShowUpdateAlert
                next.userApis[position] = entry
                try await commit(next, affected: [id], reload: entry.metadata.enabled, candidate: candidate, update: update)
            } else {
                next.userApis.append(entry)
                try storage.save(next)
                index = next
            }
            return entry.metadata
        } catch {
            guard let token else { throw error }
            guard candidateGeneration == token else { throw SourceHostError.superseded }
            candidateGeneration = nil
            do { try await standby.unloadScript(generation: token) }
            catch let reason as SourceHostError {
                if index.generation == update?.generation && reason != .superseded { cleanupError = reason }
            }
            throw error
        }
    }

    private func checkDuplicate(_ entry: StoredScript) throws {
        if let duplicate = index.userApis.first(where: {
            $0.metadata.id != entry.metadata.id && $0.metadata.scriptRevision == entry.metadata.scriptRevision
        }) { throw SourceStorageError.duplicate(duplicate.metadata.id) }
    }

    private func initialize(_ entry: StoredScript, on session: SourceHostSession,
                            generation: UInt64, update: Update? = nil) async throws -> SourceActions {
        let info = entry.metadata
        try await session.loadScript(generation: generation, scriptId: info.id, source: entry.script, info: info.info)
        // 加载回包到达前可能已切换选择，不能再替失效代次发起带 HTTP 权限的探测。
        try checkCurrent(update)
        guard sessionGeneration == generation || candidateGeneration == generation else { throw SourceHostError.superseded }
        let reply = try await session.evaluateManaged(generation: generation, expressionOrAction: "null", timeout: timeout)
        try Task.checkCancellation()
        return try SourceActions(reply)
    }

    public func setAllowShowUpdateAlert(_ allowed: Bool, id: String) throws {
        guard let i = index.userApis.firstIndex(where: { $0.metadata.id == id }) else { throw SourceStorageError.notFound }
        var next = index
        next.userApis[i].metadata.allowShowUpdateAlert = allowed
        try storage.save(next)
        index = next
    }

    public func restore() async throws {
        if let selected = index.selected { try await enable(id: selected.metadata.id) }
    }

    public func enable(id: String) async throws {
        guard index.userApis.contains(where: { $0.metadata.id == id }) else { throw SourceStorageError.notFound }
        var next = index
        for i in next.userApis.indices { next.userApis[i].metadata.enabled = next.userApis[i].metadata.id == id }
        try await commit(next, affected: [id], reload: true)
    }

    public func disable() async throws {
        guard let i = index.userApis.firstIndex(where: { $0.metadata.enabled }) else { return }
        var next = index
        next.userApis[i].metadata.enabled = false
        try await commit(next, affected: [], reload: true)
    }

    @discardableResult
    public func remove(ids: [String]) async throws -> [SourceScript] {
        let removing = Set(ids).intersection(scripts.map(\.id))
        guard !removing.isEmpty else { return scripts }
        var next = index
        next.userApis.removeAll { removing.contains($0.metadata.id) }
        let current = index.selected.map { removing.contains($0.metadata.id) } ?? false
        try await commit(next, affected: removing, reload: current)
        return scripts
    }

    private func nextGeneration() throws -> UInt64 {
        let persisted = index.generation
        return try Self.counter.withLock { value in
            let last = max(value, persisted)
            guard last < UInt64.max else { throw SourceStorageError.invalidIndex }
            value = last + 1
            return value
        }
    }

    // 写盘成功是唯一提交点。到首次挂起前已撤销旧能力并通知缓存，写盘失败不撤销旧会话。
    private func commit(_ proposed: SourceIndex, affected: Set<String>, reload: Bool,
                        candidate: (generation: UInt64, actions: SourceActions)? = nil, update: Update? = nil) async throws {
        try Task.checkCancellation()
        var next = proposed
        let token = try candidate?.generation ?? nextGeneration()
        next.generation = token
        try checkCurrent(update)
        try storage.save(next)
        let retireCandidate = candidateGeneration != nil
        candidateGeneration = nil
        var ids = affected
        if reload {
            if let previous = index.selected { ids.insert(previous.metadata.id) }
            finishInitialization()
            sessionGeneration = token
            initializing = next.selected != nil
            actions = nil
            if candidate != nil { swap(&host, &standby) }
            cleanupError = nil
        }
        index = next
        invalidate(SourceInvalidation(generation: token, scriptIDs: ids, selectionChanged: reload))
        // 落盘后先封住所有待退役会话的 HTTP 授权，再等待任一连接完成取消回执。
        if reload { await host.revokeHTTP(before: token) }
        if retireCandidate {
            await standby.revokeHTTP(before: token)
            do { try await standby.unload(before: token) }
            catch let error as SourceHostError {
                if index.generation == token && error != .superseded { cleanupError = error }
            }
        }
        guard reload else { return }
        guard sessionGeneration == token else { throw SourceHostError.superseded }
        if let candidate {
            actions = candidate.actions
            finishInitialization()
            return
        }
        guard let entry = next.selected else {
            // 删除已落盘。清理失败不复活已删除脚本，单独暴露宿主清理错误。
            do { try await host.unload(before: token) }
            catch let error as SourceHostError {
                if sessionGeneration == token { cleanupError = error }
            }
            return
        }
        defer { if sessionGeneration == token { finishInitialization() } }
        do {
            let allowed = try await initialize(entry, on: host, generation: token)
            guard sessionGeneration == token else { throw SourceHostError.superseded }
            actions = allowed
        } catch {
            guard sessionGeneration == token else { throw SourceHostError.superseded }
            do { try await host.unloadScript(generation: token) }
            catch let reason as SourceHostError {
                if sessionGeneration == token && reason != .superseded { cleanupError = reason }
            }
            guard sessionGeneration == token else { throw SourceHostError.superseded }
            throw error
        }
    }

    private func finishInitialization() {
        initializing = false
        for waiter in waiters.values { waiter.finish() }
        waiters.removeAll()
    }

    // 初始化等待与正式取源分别计时。单个等待者取消或超时不能终止其他等待者和初始化本身。
    private func ready(for request: SourceRequest) async throws -> SourceActions {
        if initializing {
            let deadline = ContinuousClock.now + .milliseconds(timeout)
            let (stream, waiter) = AsyncStream<Void>.makeStream()
            waiters[request.requestId] = waiter
            let timer = Task {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                waiter.finish()
            }
            defer {
                timer.cancel()
                waiters.removeValue(forKey: request.requestId)
            }
            var iterator = stream.makeAsyncIterator()
            _ = await iterator.next()
            guard ContinuousClock.now < deadline else { throw SourceHostError.timeout }
        }
        guard !Task.isCancelled else { throw SourceHostError.cancelled }
        guard sessionGeneration == request.generation else { throw SourceHostError.superseded }
        guard let actions else { throw SourceHostError.hostUnavailable }
        return actions
    }

    public func request(musicInfo: LegacyJSON, action: SourceAction, quality: Quality? = nil,
                        accountScope: String, downloadId: String? = nil) async throws -> SourceResult {
        guard let script = index.selected?.metadata, let token = sessionGeneration, initializing || actions != nil
        else { throw SourceHostError.hostUnavailable }
        let target = try ReleaseIdentity(musicInfo: musicInfo, quality: quality, downloadId: downloadId)
        guard requestSequence < UInt64.max else { throw SourceHostError.invalidRequest }
        requestSequence += 1
        let request = try SourceRequest(requestId: "\(token):\(requestSequence)", scriptId: script.id,
                                        scriptVersion: script.version,
                                        scriptRevision: script.scriptRevision, generation: token, action: action,
                                        target: target, accountScope: accountScope)
        let outcome: SourceOutcome
        do {
            let allowed = try await ready(for: request)
            try allowed.check(request)
            let reply = try await host.evaluateManaged(generation: token,
                expressionOrAction: SourceActions.message(request, music: musicInfo), timeout: timeout)
            let result = try SourceActions.unpack(reply)
            if let alert = result.alert, !Task.isCancelled, sessionGeneration == token,
               actions?.alert == nil, index.selected?.metadata.allowShowUpdateAlert == true {
                actions?.alert = alert
            }
            outcome = SourceActions.outcome(result.value, action: action)
        } catch let error as SourceHostError {
            outcome = SourceActions.failure(error)
        } catch let code as SourceErrorCode {
            outcome = .failure(code: code)
        }
        let final: SourceOutcome
        if sessionGeneration != token { final = .failure(code: .superseded) }
        else if Task.isCancelled { final = .cancelled }
        else { final = outcome }
        do { return try SourceResult(request: request, outcome: final, expiresAt: nil) }
        catch ContractError.invalidField {
            // 守卫可规范化的地址原文仍须满足域层的 URL 契约。
            return try SourceResult(request: request, outcome: .failure(code: .invalidResponse), expiresAt: nil)
        }
    }

    /// 已返回但尚未使用的结果也可能过期。缓存写入或起播提交须在此同步闭包内完成。
    @discardableResult
    public func consume(_ result: SourceResult, _ apply: @Sendable (SourceResult) -> Void) -> Bool {
        let request = result.request
        guard !Task.isCancelled, let current = activeScript, sessionGeneration == request.generation,
              current.id == request.scriptId, current.version == request.scriptVersion,
              current.scriptRevision == request.scriptRevision else { return false }
        switch result.outcome {
        case .failure, .cancelled: return false
        case .lyric, .pic, .musicUrl:
            apply(result)
            return true
        }
    }
}

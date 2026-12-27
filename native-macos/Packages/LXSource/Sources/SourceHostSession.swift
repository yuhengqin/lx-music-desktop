import Foundation
import LXDomain
import LXNetwork
import OSLog

/// 应用内共享一个 XPC 服务。同步 JS 串行派发，等待中的请求留在客户端。
public actor SourceHostSession {
    private static let client = ScriptHTTPClient()
    public static let shared = SourceHostSession(executor: client)

    public static func updateProxy(_ proxy: ScriptHTTPProxy?) { client.updateProxy(proxy) }

    @_spi(HostCheck) public init(executor: any ScriptRequestExecutor) {
        self.init { SourceHostConnection(executor: executor, onDisconnect: $0) }
    }

    private enum Output: Sendable {
        case peer(HostProcess), done, json(LegacyJSON), accessDenied(Int32)
    }
    private typealias Outcome = Result<Output, SourceHostError>

    private struct Job {
        let id: UUID
        let command: HostCommand
        let isolated: Bool
        let deadline: ContinuousClock.Instant
        let continuation: CheckedContinuation<Outcome, Never>
        let timer: Task<Void, Never>

        var expired: Bool { ContinuousClock.now >= deadline }

        func complete(_ outcome: Outcome) {
            resume(expired ? .failure(.timeout) : outcome)
        }

        func resume(_ outcome: Outcome) {
            timer.cancel()
            continuation.resume(returning: outcome)
        }
    }

    private let connect: @Sendable (@escaping DisconnectHandler) -> any HostConnection
    private let loadTimeout: Int
    private var connection: (any HostConnection)?
    private var connectionID: UUID?
    private var instanceId: String?
    private var generation: UInt64?
    private var replacing: UInt64?
    private var script: HostCommand?
    private var needsRestore = false
    private var requestIDs = Set<String>()
    private var jobs: [Job] = []
    private var inFlight: UUID?
    private var isolatedJobs: [UUID: Job] = [:]
    private static let cleanupTimeout = 500
    private var cancellations: [UUID: Task<Void, Never>] = [:]
    private var parsing: [UUID: Job] = [:]
    private enum Cleanup { case ready, waiting(Task<Void, Never>), failed }
    private var cleanup = Cleanup.ready

    init(loadTimeout: Int = HostCommand.defaultTimeout,
         connect: @escaping @Sendable (@escaping DisconnectHandler) -> any HostConnection) {
        self.loadTimeout = loadTimeout
        self.connect = connect
    }

    public func ping() async throws -> Int32 {
        try await checkedPeer().pid
    }

    @_spi(HostCheck) public func checkedPeer() async throws -> HostProcess {
        guard case .peer(let peer) = try await submit(.ping) else { throw SourceHostError.invalidResponse }
        return peer
    }

    @_spi(HostCheck) public func checkSandbox(_ probe: UUID) async throws -> Int32 {
        guard case .accessDenied(let code) = try await submit(.checkSandbox(probe)) else {
            throw SourceHostError.invalidResponse
        }
        return code
    }

    public func loadScript(generation next: UInt64, scriptId: String, source: String) async throws {
        let command = HostCommand.loadScript(generation: next, scriptId: scriptId, source: source)
        try command.validate()
        guard generation.map({ next > $0 }) ?? true else { throw SourceHostError.superseded }
        let previous = supersede()
        generation = next
        if let previous {
            replacing = next
            defer { if replacing == next { replacing = nil } }
            try await unloadPeer(previous)
            guard replacing == next else { throw SourceHostError.superseded }
        }
        _ = try await submit(command, timeout: loadTimeout)
    }

    public func unloadScript(generation current: UInt64) async throws {
        guard generation == current else { throw SourceHostError.superseded }
        if terminationFailed { throw SourceHostError.terminationFailed }
        if script == nil && replacing != current {
            guard case .loadScript = jobs.first?.command else { throw SourceHostError.superseded }
        }
        var unloadError: (any Error)?
        if let previous = supersede() {
            do { try await unloadPeer(previous) } catch { unloadError = error }
        }
        // 连接可能在卸载前已经失效，也可能由本次撤权或卸载超时触发终止。
        if case .waiting(let termination) = cleanup { await termination.value }
        if terminationFailed { throw SourceHostError.terminationFailed }
        if let unloadError { throw unloadError }
        if Task.isCancelled { throw SourceHostError.cancelled }
    }

    private func unloadPeer(_ previous: UInt64) async throws {
        _ = try await submit(.unloadScript(generation: previous), timeout: Self.cleanupTimeout)
    }

    /// timeout 为毫秒，包含排队、重连、重载及 JSON 解析时间。
    public func evaluate(
        generation current: UInt64, requestId: String, expressionOrAction: String, timeout: Int = 20_000
    ) async throws -> LegacyJSON {
        try await evaluate(generation: current, requestId: requestId, expressionOrAction: expressionOrAction,
                           timeout: timeout, isolated: false)
    }

    /// 每次重放脚本并等待返回的 Promise，取消只撤回该 VM 及其 HTTP 子请求。
    public func evaluateIsolated(
        generation current: UInt64, requestId: String, expressionOrAction: String, timeout: Int = 20_000
    ) async throws -> LegacyJSON {
        try await evaluate(generation: current, requestId: requestId, expressionOrAction: expressionOrAction,
                           timeout: timeout, isolated: true)
    }

    private func evaluate(
        generation current: UInt64, requestId: String, expressionOrAction: String, timeout: Int, isolated: Bool
    ) async throws -> LegacyJSON {
        guard generation == current, script != nil else { throw SourceHostError.superseded }
        let command = HostCommand.evaluate(
            generation: current, requestId: requestId, expressionOrAction: expressionOrAction, timeout: timeout
        )
        try command.validate()
        guard requestIDs.insert(requestId).inserted else { throw SourceHostError.duplicateRequest }
        guard case .json(let json) = try await submit(command, timeout: timeout, isolated: isolated) else {
            throw SourceHostError.invalidResponse
        }
        return json
    }

    public func cancel(generation current: UInt64, requestId: String) {
        guard current == generation,
              let job = jobs.first(where: { $0.command.requestId == requestId })
                ?? isolatedJobs.values.first(where: { $0.command.requestId == requestId })
                ?? parsing.values.first(where: { $0.command.requestId == requestId }) else { return }
        abort(job.id, reason: .cancelled)
    }

    private func submit(
        _ command: HostCommand, timeout: Int = HostCommand.defaultTimeout, isolated: Bool = false
    ) async throws -> Output {
        let id = UUID()
        let deadline = ContinuousClock.now + .milliseconds(timeout)
        let result: Outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let timer = Task {
                    do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                    abort(id, reason: .timeout)
                }
                let job = Job(id: id, command: command, isolated: isolated, deadline: deadline,
                              continuation: continuation, timer: timer)
                if Task.isCancelled {
                    // 撤权与入队之间也可能收到取消，此时没有后续命令代为清理旧 VM。
                    if case .unloadScript = command { reset(terminate: true) }
                    job.complete(.failure(.cancelled))
                    return
                }
                jobs.append(job)
                dispatchNext()
            }
        } onCancel: {
            Task { await self.abort(id, reason: .cancelled) }
        }
        // 加载成功时已在同一 actor 回合内裁决并提交，恢复调度不能再改判超时。
        if case .loadScript = command, case .success(.done) = result { return .done }
        guard ContinuousClock.now < deadline else { throw SourceHostError.timeout }
        return try result.get()
    }

    private func dispatchNext() {
        guard inFlight == nil else { return }
        while let job = jobs.first {
            if job.expired || terminationFailed {
                if case .unloadScript = job.command { reset(terminate: true) }
                jobs.removeFirst().complete(.failure(job.expired ? .timeout : .terminationFailed))
                continue
            }
            guard case .ready = cleanup else { return }
            let command: HostCommand
            if connection == nil {
                let id = UUID()
                connectionID = id
                connection = connect { [weak self] in
                    Task { await self?.disconnected(id) }
                }
                command = .ping
            } else if needsRestore, let script, case .evaluate = job.command {
                command = script
            } else {
                command = job.command
            }
            // 建连本身也可能耗时，不能留下跳过握手的连接。
            if job.expired {
                reset(terminate: instanceId != nil)
                continue
            }
            if job.isolated, command == job.command {
                isolatedJobs[job.id] = jobs.removeFirst()
                let request = HostRequest(command: command, expectedInstanceId: instanceId, mode: .isolated)
                connection?.send(request) { [weak self] response in
                    Task { await self?.receivedIsolated(response, id: job.id) }
                }
                continue
            }
            let token = UUID()
            inFlight = token
            let request = HostRequest(command: command, expectedInstanceId: instanceId)
            connection?.send(request) { [weak self] response in
                Task { await self?.received(response, command: command, token: token) }
            }
            return
        }
    }

    private func receivedIsolated(_ response: Result<HostReply, SourceHostError>, id: UUID) {
        guard let job = isolatedJobs[id] else { return }
        let reply: HostReply
        do { reply = try response.get() } catch { return abort(id, reason: error) }
        guard reply.generation == job.command.generation, reply.requestId == job.command.requestId else { return }
        guard reply.instanceId == instanceId, reply.result != .failure(.instanceMismatch) else {
            isolatedJobs.removeValue(forKey: id)?.complete(.failure(.instanceMismatch))
            // 同一连接上的同步求值可能已产生副作用，绝不能在重连后重放。
            if inFlight != nil { jobs.removeFirst().complete(.failure(.hostUnavailable)) }
            reset(terminate: true)
            dispatchNext()
            return
        }
        if job.expired { return abort(id, reason: .timeout) }
        if case .failure(let error) = reply.result, error == .timeout || error == .cancelled {
            return abort(id, reason: error)
        }
        isolatedJobs.removeValue(forKey: id)
        switch reply.result {
        case .json(let data) where data.count <= HostCommand.resultLimit:
            parsing[id] = job
            parse(data, id: id, deadline: job.deadline)
        case .failure(let error): job.complete(.failure(error))
        default: job.complete(.failure(.invalidResponse))
        }
    }

    private func received(_ response: Result<HostReply, SourceHostError>, command: HostCommand, token: UUID) {
        guard inFlight == token, let job = jobs.first else { return }
        let reply: HostReply
        do { reply = try response.get() } catch { return abort(job.id, reason: error) }
        guard reply.generation == command.generation, reply.requestId == command.requestId else {
            Logger(subsystem: "com.lxmusic.native.validation", category: "SourceHost")
                .error("丢弃代次或请求标识不匹配的宿主响应")
            return
        }
        let initialPing = instanceId == nil && command == .ping
        guard !reply.instanceId.isEmpty, initialPing || reply.instanceId == instanceId,
              reply.result != .failure(.instanceMismatch) else {
            Logger(subsystem: "com.lxmusic.native.validation", category: "SourceHost")
                .error("宿主实例标识不匹配，已中断连接")
            return abort(job.id, reason: .instanceMismatch)
        }
        guard !job.expired else { return abort(job.id, reason: .timeout) }
        inFlight = nil
        let outcome: Outcome
        switch (command, reply.result) {
        case (.unloadScript, .failure(let error)):
            reset(terminate: true)
            outcome = .failure(error)
        case (_, .failure(let error)):
            // 即使 ping 本身就是用户请求，失败的握手也不能留下未绑定身份的连接。
            if command == .ping || error == .hostUnavailable || command != job.command {
                reset(terminate: true)
            }
            outcome = .failure(error)
        case (.ping, .pid(let pid, let startTime)):
            do {
                guard let connection else { throw SourceHostError.hostUnavailable }
                outcome = .success(.peer(try connection.bindPeer(pid, startTime: startTime)))
                instanceId = reply.instanceId
            } catch {
                reset(terminate: false)
                outcome = .failure(.hostUnavailable)
            }
        case (.checkSandbox, .accessDenied(let code)) where code == EPERM || code == EACCES:
            outcome = .success(.accessDenied(code))
        case (.evaluate, .json(let data)) where data.count <= HostCommand.resultLimit:
            parsing[job.id] = jobs.removeFirst()
            parse(data, id: job.id, deadline: job.deadline)
            dispatchNext()
            return
        case (.unloadScript, .done):
            outcome = .success(.done)
        case (.loadScript, .done):
            // 上面的 token 与截止时间检查是加载的唯一裁决点。重载只推进原求值请求。
            needsRestore = false
            if case .loadScript = job.command {
                script = command
                jobs.removeFirst().resume(.success(.done))
            }
            dispatchNext()
            return
        default:
            reset(terminate: true)
            outcome = .failure(.invalidResponse)
        }
        // 成功的前置握手只推进原请求，不能提前恢复 continuation。
        if case .success = outcome, command != job.command {
            dispatchNext()
            return
        }
        jobs.removeFirst().complete(outcome)
        dispatchNext()
    }

    private func parse(_ data: Data, id: UUID, deadline: ContinuousClock.Instant) {
        Task.detached {
            let result: Outcome
            if ContinuousClock.now >= deadline {
                result = .failure(.timeout)
            } else if let json = try? LegacyJSON(data) {
                result = .success(.json(json))
            } else {
                result = .failure(.invalidResponse)
            }
            await self.parsed(id, ContinuousClock.now >= deadline ? .failure(.timeout) : result)
        }
    }

    private func parsed(_ id: UUID, _ result: Outcome) {
        parsing.removeValue(forKey: id)?.complete(result)
    }

    private func disconnected(_ id: UUID) {
        guard id == connectionID else { return }
        reset(terminate: true)
        if !jobs.isEmpty { jobs.removeFirst().complete(.failure(.hostUnavailable)) }
        dispatchNext()
    }

    private func reset(terminate: Bool) {
        for timer in cancellations.values { timer.cancel() }
        cancellations.removeAll()
        for job in isolatedJobs.values { job.complete(.failure(.hostUnavailable)) }
        isolatedJobs.removeAll()
        inFlight = nil
        connectionID = nil
        instanceId = nil
        let terminatePeer = connection?.invalidate()
        connection = nil
        needsRestore = script != nil
        guard terminate, let terminatePeer else { return }
        cleanup = .waiting(Task.detached {
            do {
                try await terminatePeer()
                await self.cleaned(.ready)
            } catch {
                Logger(subsystem: "com.lxmusic.native.validation", category: "SourceHost")
                    .error("无法确认旧宿主退出，已禁止重连：\(String(describing: error), privacy: .public)")
                await self.cleaned(.failed)
            }
        })
    }

    private var terminationFailed: Bool {
        if case .failed = cleanup { return true }
        return false
    }

    private func cleaned(_ state: Cleanup) {
        cleanup = state
        dispatchNext()
    }

    private func abort(_ id: UUID, reason: SourceHostError) {
        if let job = isolatedJobs.removeValue(forKey: id) {
            let request = HostRequest(command: job.command, expectedInstanceId: instanceId, mode: .cancel)
            let deadline = ContinuousClock.now + .milliseconds(Self.cleanupTimeout)
            cancellations[id] = Task {
                do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                cancellationFinished(id, confirmed: false)
            }
            connection?.send(request) { [weak self] response in
                let confirmed: Bool
                if case .success(let reply) = response {
                    confirmed = ContinuousClock.now < deadline && reply.instanceId == request.expectedInstanceId &&
                        reply.generation == request.command.generation && reply.requestId == request.command.requestId &&
                        reply.result == .done
                } else { confirmed = false }
                Task { await self?.cancellationFinished(id, confirmed: confirmed) }
            }
            job.complete(.failure(reason))
            return
        }
        if let job = parsing.removeValue(forKey: id) {
            job.complete(.failure(reason))
            return
        }
        guard let index = jobs.firstIndex(where: { $0.id == id }) else { return }
        if index == 0 && inFlight != nil { reset(terminate: true) }
        jobs.remove(at: index).complete(.failure(reason))
        dispatchNext()
    }

    private func cancellationFinished(_ id: UUID, confirmed: Bool) {
        guard let timer = cancellations.removeValue(forKey: id) else { return }
        timer.cancel()
        guard !confirmed else { return }
        // 不能重放已发送、可能有副作用的同步命令。尚未派发的命令仍可等待恢复。
        if inFlight != nil { jobs.removeFirst().complete(.failure(.hostUnavailable)) }
        reset(terminate: true)
        dispatchNext()
    }

    // 同一个 actor 回合内撤权。只有空闲且调用者仍有效的连接才尝试有界卸载。
    private func supersede() -> UInt64? {
        connection?.revokeHTTP()
        let previous = script != nil && !needsRestore ? generation : nil
        let terminate = inFlight != nil || !isolatedJobs.isEmpty || !cancellations.isEmpty ||
            (previous != nil && Task.isCancelled)
        script = nil
        replacing = nil
        needsRestore = false
        requestIDs.removeAll()
        for job in isolatedJobs.values { job.complete(.failure(.superseded)) }
        isolatedJobs.removeAll()
        if terminate { reset(terminate: true) }
        for job in jobs { job.complete(.failure(.superseded)) }
        for job in parsing.values { job.complete(.failure(.superseded)) }
        jobs.removeAll()
        parsing.removeAll()
        return terminate ? nil : previous
    }
}

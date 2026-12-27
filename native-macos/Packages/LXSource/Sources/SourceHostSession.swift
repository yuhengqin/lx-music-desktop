import Foundation
import LXDomain
import OSLog

/// 应用内共享一个 XPC 服务。同步 JS 串行派发，等待中的请求留在客户端。
public actor SourceHostSession {
    public static let shared = SourceHostSession { SourceHostConnection(onDisconnect: $0) }

    private enum Output: Sendable {
        case peer(HostProcess), done, json(LegacyJSON), accessDenied(Int32)
    }
    private typealias Outcome = Result<Output, SourceHostError>

    private struct Job {
        let id: UUID
        let command: HostCommand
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
    private var script: HostCommand?
    private var needsRestore = false
    private var requestIDs = Set<String>()
    private var jobs: [Job] = []
    private var inFlight: UUID?
    private var parsing: [UUID: Job] = [:]
    private enum Cleanup { case ready, waiting, failed }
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
        supersede()
        generation = next
        _ = try await submit(command, timeout: loadTimeout)
    }

    public func unloadScript(generation current: UInt64) async throws {
        guard generation == current else { throw SourceHostError.superseded }
        if script == nil {
            guard case .loadScript = jobs.first?.command else { throw SourceHostError.superseded }
        }
        let loaded = script != nil && !needsRestore
        supersede()
        if loaded, connection != nil { _ = try await submit(.unloadScript(generation: current)) }
    }

    /// timeout 为毫秒，包含排队、重连、重载及 JSON 解析时间。
    public func evaluate(
        generation current: UInt64, requestId: String, expressionOrAction: String, timeout: Int = 20_000
    ) async throws -> LegacyJSON {
        guard generation == current, script != nil else { throw SourceHostError.superseded }
        let command = HostCommand.evaluate(
            generation: current, requestId: requestId, expressionOrAction: expressionOrAction, timeout: timeout
        )
        try command.validate()
        guard requestIDs.insert(requestId).inserted else { throw SourceHostError.duplicateRequest }
        guard case .json(let json) = try await submit(command, timeout: timeout) else {
            throw SourceHostError.invalidResponse
        }
        return json
    }

    public func cancel(generation current: UInt64, requestId: String) {
        guard current == generation,
              let job = jobs.first(where: { $0.command.requestId == requestId })
                ?? parsing.values.first(where: { $0.command.requestId == requestId }) else { return }
        abort(job.id, reason: .cancelled)
    }

    private func submit(_ command: HostCommand, timeout: Int = HostCommand.defaultTimeout) async throws -> Output {
        let id = UUID()
        let deadline = ContinuousClock.now + .milliseconds(timeout)
        let result: Outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let timer = Task {
                    do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
                    abort(id, reason: .timeout)
                }
                let job = Job(id: id, command: command, deadline: deadline, continuation: continuation, timer: timer)
                if Task.isCancelled {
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
            if job.expired || cleanup == .failed {
                jobs.removeFirst().complete(.failure(job.expired ? .timeout : .terminationFailed))
                continue
            }
            guard cleanup == .ready else { return }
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
                reset(terminate: false)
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
        inFlight = nil
        connectionID = nil
        instanceId = nil
        let terminatePeer = connection?.invalidate()
        connection = nil
        needsRestore = script != nil
        guard terminate, let terminatePeer else { return }
        cleanup = .waiting
        Task.detached {
            do {
                try await terminatePeer()
                await self.cleaned(.ready)
            } catch {
                Logger(subsystem: "com.lxmusic.native.validation", category: "SourceHost")
                    .error("无法确认旧宿主退出，已禁止重连：\(String(describing: error), privacy: .public)")
                await self.cleaned(.failed)
            }
        }
    }

    private func cleaned(_ state: Cleanup) {
        cleanup = state
        dispatchNext()
    }

    private func abort(_ id: UUID, reason: SourceHostError) {
        if let job = parsing.removeValue(forKey: id) {
            job.complete(.failure(reason))
            return
        }
        guard let index = jobs.firstIndex(where: { $0.id == id }) else { return }
        if index == 0 && inFlight != nil { reset(terminate: true) }
        jobs.remove(at: index).complete(.failure(reason))
        dispatchNext()
    }

    private func supersede() {
        script = nil
        needsRestore = false
        requestIDs.removeAll()
        if inFlight != nil { reset(terminate: true) }
        for job in jobs { job.complete(.failure(.superseded)) }
        for job in parsing.values { job.complete(.failure(.superseded)) }
        jobs.removeAll()
        parsing.removeAll()
    }
}

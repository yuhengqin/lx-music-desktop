import Foundation
import LXNetwork
import Testing
import os
@_spi(HostCheck) @testable import LXSource
@testable import LXSourceHostRuntime

private struct Pending: Sendable {
    let id: String
    let generation: UInt64
    let instanceId: String
    let respond: HostCallback
    let disconnect: DisconnectHandler

    func reply(_ result: HostResult) {
        respond(.success(HostReply(generation: generation, requestId: id, instanceId: instanceId, result: result)))
    }
}

private func nextEvent<Event: Sendable>(_ stream: AsyncStream<Event>) async throws -> Event {
    try await withThrowingTaskGroup(of: Event.self) { group in
        group.addTask {
            guard let pending = await stream.first(where: { _ in true }) else { throw POSIXError(.EPIPE) }
            return pending
        }
        group.addTask {
            try await Task.sleep(for: .seconds(3))
            throw POSIXError(.ETIMEDOUT)
        }
        defer { group.cancelAll() }
        return try #require(try await group.next())
    }
}

private final class ControlledHost: HostConnection {
    typealias BridgeReply = @Sendable (Data, String?) -> Void
    enum LoadTiming {
        case normal, stalled, late
        case stallUnload(AsyncStream<UInt64>.Continuation)
        case delayNextPing(AsyncStream<@Sendable () -> Void>.Continuation)
    }

    let processIdentifier: Int32 = getpid() + 1
    let pending: AsyncStream<Pending>.Continuation
    let disconnect: DisconnectHandler

    let cleanup: HostCleanup?
    let loadTiming: LoadTiming
    let delayAfterReply: Bool
    let bridge: AsyncStream<BridgeReply>.Continuation?
    private let instanceId = UUID().uuidString
    private var handshaken = false
    private var loaded: UInt64?

    init(_ pending: AsyncStream<Pending>.Continuation, _ disconnect: @escaping DisconnectHandler,
         cleanup: HostCleanup? = nil, loadTiming: LoadTiming = .normal, delayAfterReply: Bool = false,
         bridge: AsyncStream<BridgeReply>.Continuation? = nil) {
        self.bridge = bridge
        self.loadTiming = loadTiming
        self.delayAfterReply = delayAfterReply
        self.cleanup = cleanup
        self.pending = pending
        self.disconnect = disconnect
    }

    func send(_ request: HostRequest, reply respond: @escaping HostCallback) {
        let command = request.command
        func reply(_ result: HostResult) {
            respond(.success(HostReply(generation: command.generation, requestId: command.requestId,
                                       instanceId: instanceId, result: result)))
        }
        guard handshaken ? request.expectedInstanceId == instanceId : command == .ping && request.expectedInstanceId == nil
        else { return reply(.failure(.instanceMismatch)) }
        switch command {
        case .ping:
            if handshaken, case .delayNextPing = loadTiming { Thread.sleep(forTimeInterval: 0.3) }
            handshaken = true
            reply(.pid(processIdentifier, startTime: 1))
        case .loadScript(let generation, _, _, _):
            loaded = generation
            switch loadTiming {
            case .normal, .stallUnload: reply(.done)
            case .stalled: break
            case .late:
                Thread.sleep(forTimeInterval: 0.15)
                reply(.done)
            case .delayNextPing(let channel):
                let done = HostReply(generation: generation, requestId: nil, instanceId: instanceId, result: .done)
                channel.yield { respond(.success(done)) }
            }
        case .unloadScript(let current):
            if case .stallUnload(let channel) = loadTiming {
                channel.yield(current)
                return
            }
            loaded = nil
            reply(.done)
        case .platformSDK, .platformBridge:
            guard let bridge else { return reply(.failure(.invalidRequest)) }
            bridge.yield { [instanceId] bytes, id in
                respond(.success(HostReply(generation: nil, requestId: id, instanceId: instanceId, result: .json(bytes))))
            }
        case .checkSandbox, .checkSyntax: reply(.failure(.invalidRequest))
        case .evaluate where delayAfterReply:
            // 故意阻塞模拟传输，让已投递的成功回调和超时处理都晚于截止时间。
            reply(.json(Data("1".utf8)))
            Thread.sleep(forTimeInterval: 0.1)
        case .evaluate(let generation, let id, _, _):
            guard loaded == generation else { return reply(.failure(.superseded)) }
            pending.yield(Pending(id: id, generation: generation, instanceId: instanceId,
                                  respond: respond, disconnect: disconnect))
        }
    }

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        guard pid == processIdentifier, startTime == 1 else { throw SourceHostError.invalidResponse }
        return HostProcess(pid: pid, startTime: startTime)
    }

    func revokeHTTP() {} // 此替身没有反向通道。

    func invalidate() -> HostCleanup? { cleanup }
}

@Test("在途平台计算取消或超时不终止宿主，同连接音源和下一条平台响应仍归各自请求", arguments: [true, false])
func platformCancellationIsolation(cancel: Bool) async throws {
    let (requests, channel) = AsyncStream<Pending>.makeStream()
    let (responses, bridge) = AsyncStream<ControlledHost.BridgeReply>.makeStream()
    defer { channel.finish(); bridge.finish() }
    let terminations = OSAllocatedUnfairLock(initialState: 0)
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { terminations.withLock { $0 += 1 } }, bridge: bridge)
    }
    try await host.loadScript(generation: 1, scriptId: "test", source: "1")
    let user = Task { try await host.evaluateIsolated(generation: 1, requestId: "user", expressionOrAction: "1") }
    let pending = try await nextEvent(requests)
    let invocation = PlatformBridgeInvocation(platform: .kg, operation: "boards", payload: Data("{}".utf8))
    let first = Task { try await host.platformBridge(invocation, timeout: cancel ? 1000 : 80) }
    let late = try await nextEvent(responses)
    if cancel {
        first.cancel()
        await #expect(throws: CancellationError.self) { try await first.value }
    } else {
        await #expect(throws: PlatformError.timeout) { try await first.value }
    }
    let next = Task { try await host.invoke(invocation) }
    pending.reply(.json(Data("1".utf8)))
    late(Data("2".utf8), nil)
    let current = try await nextEvent(responses)
    current(Data("3".utf8), nil)
    #expect(try await next.value == Data("3".utf8))
    #expect(terminations.withLock { $0 } == 0)
    #expect(try await user.value.bytes == Data("1".utf8))
}

@Test("已丢弃的平台错号回包只等原请求超时，不阻塞下一次派发")
func platformMismatchedReply() async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    let (responses, bridge) = AsyncStream<ControlledHost.BridgeReply>.makeStream()
    defer { channel.finish(); bridge.finish() }
    let terminations = OSAllocatedUnfairLock(initialState: 0)
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { terminations.withLock { $0 += 1 } }, bridge: bridge)
    }
    let invocation = PlatformBridgeInvocation(platform: .kg, operation: "boards", payload: Data("{}".utf8))
    let first = Task { try await host.platformBridge(invocation, timeout: 120) }
    let wrong = try await nextEvent(responses)
    wrong(Data("1".utf8), "unrelated")
    await #expect(throws: PlatformError.timeout) { try await first.value }
    let next = Task { try await host.platformBridge(invocation, timeout: 1000) }
    let valid = try await nextEvent(responses)
    valid(Data("2".utf8), nil)
    #expect(try await next.value == Data("2".utf8))
    #expect(terminations.withLock { $0 } == 0)
}

@Test("新连接即使知道当前实例标识也必须先握手，旧实例命令无法执行")
func requireHandshake() throws {
    let instance = UUID().uuidString
    let old = UUID().uuidString
    var binding = HostBinding(instanceId: instance)
    let engine = SourceHostEngine()
    let load = HostCommand.loadScript(generation: 1, scriptId: "test", source: "let n = 42")
    let ping = HostRequest(command: .ping, expectedInstanceId: nil)
    let current = HostRequest(command: load, expectedInstanceId: instance)
    let stale = HostRequest(command: load, expectedInstanceId: old)
    #expect(binding.respond(to: stale, execute: engine.perform).result == .failure(.instanceMismatch))
    #expect(binding.respond(to: current, execute: engine.perform).result == .failure(.instanceMismatch))
    #expect(binding.respond(to: ping) { _ in .failure(.hostUnavailable) }.result == .failure(.hostUnavailable))
    #expect(binding.respond(to: current, execute: engine.perform).result == .failure(.instanceMismatch))
    let handshake = binding.respond(to: ping, execute: engine.perform)
    let start = try #require(try processStartTime(getpid()))
    #expect(handshake.result == .pid(getpid(), startTime: start))
    #expect(handshake.instanceId == instance)
    #expect(binding.respond(to: stale, execute: engine.perform).result == .failure(.instanceMismatch))
    let unbound = HostRequest(command: load, expectedInstanceId: nil)
    #expect(binding.respond(to: unbound, execute: engine.perform).result == .failure(.instanceMismatch))
    #expect(binding.respond(to: current, execute: engine.perform).result == .done)
    var another = HostBinding(instanceId: instance)
    #expect(another.respond(to: current, execute: engine.perform).result == .failure(.instanceMismatch))
    let unload = HostRequest(command: .unloadScript(generation: 1), expectedInstanceId: old)
    #expect(binding.respond(to: unload, execute: engine.perform).result == .failure(.instanceMismatch))
    let evaluate = HostCommand.evaluate(generation: 1, requestId: "r", expressionOrAction: "n", timeout: 500)
    let rejected = binding.respond(to: HostRequest(command: evaluate, expectedInstanceId: old), execute: engine.perform)
    #expect(rejected.result == .failure(.instanceMismatch))
    #expect(rejected.generation == 1 && rejected.requestId == "r" && rejected.instanceId == instance)
    let accepted = binding.respond(to: HostRequest(command: evaluate, expectedInstanceId: instance), execute: engine.perform)
    #expect(accepted.result == .json(Data("42".utf8)))
    #expect(accepted.generation == 1 && accepted.requestId == "r" && accepted.instanceId == instance)
}

@Test("回包代次或请求标识错误时丢弃结果，保留原请求的截止时间", .timeLimit(.minutes(1)))
func mismatchedReply() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    for (id, generation, returnedId) in [("first", UInt64(2), "first"), ("second", 1, "first")] {
        let work = Task {
            try await host.evaluate(generation: 1, requestId: id, expressionOrAction: "1", timeout: 200)
        }
        let event = try await nextEvent(stream)
        event.respond(.success(HostReply(generation: generation, requestId: returnedId, instanceId: event.instanceId,
                                         result: .json(Data("99".utf8)))))
        await #expect(throws: SourceHostError.timeout) { try await work.value }
    }
}

@Test("错误实例的成功回包和宿主拒绝都使连接失效，下一请求重新握手加载", .timeLimit(.minutes(1)))
func instanceRecovery() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let cleanups = OSAllocatedUnfairLock(initialState: 0)
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { cleanups.withLock { $0 += 1 } })
    }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let first = Task { try await host.evaluate(generation: 1, requestId: "a", expressionOrAction: "1") }
    let old = try await nextEvent(stream)
    old.respond(.success(HostReply(generation: 1, requestId: "a", instanceId: UUID().uuidString,
                                   result: .json(Data("99".utf8)))))
    await #expect(throws: SourceHostError.instanceMismatch) { try await first.value }
    let second = Task { try await host.evaluate(generation: 1, requestId: "b", expressionOrAction: "1") }
    let rejected = try await nextEvent(stream)
    #expect(rejected.instanceId != old.instanceId)
    rejected.reply(.failure(.instanceMismatch))
    await #expect(throws: SourceHostError.instanceMismatch) { try await second.value }
    let third = Task { try await host.evaluate(generation: 1, requestId: "c", expressionOrAction: "1") }
    let fresh = try await nextEvent(stream)
    #expect(fresh.instanceId != rejected.instanceId)
    #expect(cleanups.withLock { $0 } == 2)
    fresh.reply(.json(Data("1".utf8)))
    #expect(try await third.value.bytes == Data("1".utf8))
}

@Test("加载完成回包晚于截止时间时清理宿主，该代次不可求值", .timeLimit(.minutes(1)))
func expiredLoad() async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let cleaned = OSAllocatedUnfairLock(initialState: false)
    let host = SourceHostSession(loadTimeout: 75) { disconnect in
        ControlledHost(channel, disconnect, cleanup: { cleaned.withLock { $0 = true } },
                       loadTiming: cleaned.withLock { $0 } ? .normal : .late)
    }
    _ = try await host.ping()
    await #expect(throws: SourceHostError.timeout) {
        try await host.loadScript(generation: 1, scriptId: "late", source: "1")
    }
    await #expect(throws: SourceHostError.superseded) {
        try await host.evaluate(generation: 1, requestId: "late", expressionOrAction: "1", timeout: 200)
    }
    try await host.loadScript(generation: 2, scriptId: "fresh", source: "2")
    #expect(cleaned.withLock { $0 })
}

@Test("加载已按时提交，调用者延迟恢复也不能改判超时", .timeLimit(.minutes(1)))
func committedLoad() async throws {
    // 在同一 actor 回合投递加载结果并排入 ping，让下一次同步派发延迟加载调用者恢复。
    func queuePing(_ host: isolated SourceHostSession, done: @Sendable () -> Void) async throws {
        done()
        _ = try await host.ping()
    }
    let (events, replies) = AsyncStream<@Sendable () -> Void>.makeStream()
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { replies.finish(); channel.finish() }
    let host = SourceHostSession(loadTimeout: 200) { ControlledHost(channel, $0, loadTiming: .delayNextPing(replies)) }
    let load = Task {
        let start = ContinuousClock.now
        try await host.loadScript(generation: 1, scriptId: "a", source: "1")
        return start.duration(to: .now)
    }
    let done = try await nextEvent(events)
    try await queuePing(host, done: done)
    #expect(try await load.value >= .milliseconds(200))
    let work = Task { try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "1") }
    try await nextEvent(stream).reply(.json(Data("1".utf8)))
    #expect(try await work.value.bytes == Data("1".utf8))
}

@Test("旧代次迟到响应、断连和取消不影响新代次同键请求", .timeLimit(.minutes(1)))
func lateReply() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let first = Task { try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "1") }
    let old = try await nextEvent(stream)
    try await host.loadScript(generation: 2, scriptId: "a", source: "2")
    await #expect(throws: SourceHostError.superseded) { try await first.value }
    let second = Task { try await host.evaluate(generation: 2, requestId: "r", expressionOrAction: "2") }
    let current = try await nextEvent(stream)
    old.reply(.json(Data("1".utf8)))
    old.disconnect()
    await host.cancel(generation: 1, requestId: "r")
    await #expect(throws: SourceHostError.duplicateRequest) {
        try await host.evaluate(generation: 2, requestId: "r", expressionOrAction: "3")
    }
    current.reply(.json(Data("2".utf8)))
    #expect(try await second.value.bytes == Data("2".utf8))
    try await host.unloadScript(generation: 2)
    await #expect(throws: SourceHostError.superseded) {
        try await host.evaluate(generation: 2, requestId: "r", expressionOrAction: "4")
    }
}

@Test("排队超时和取消不影响执行中的请求，超限与无效输入不派发", .timeLimit(.minutes(1)))
func queueIsolation() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let active = Task { try await host.evaluate(generation: 1, requestId: "a", expressionOrAction: "5") }
    let request = try await nextEvent(stream)
    let queued = Task { try await host.evaluate(generation: 1, requestId: "b", expressionOrAction: "6") }
    await #expect(throws: SourceHostError.timeout) {
        try await host.evaluate(generation: 1, requestId: "c", expressionOrAction: "7", timeout: 50)
    }
    await host.cancel(generation: 1, requestId: "b")
    await #expect(throws: SourceHostError.cancelled) { try await queued.value }
    await #expect(throws: SourceHostError.invalidRequest) {
        try await host.evaluate(generation: 1, requestId: "bad", expressionOrAction: "1", timeout: 0)
    }
    await #expect(throws: SourceHostError.scriptTooLarge) {
        try await host.loadScript(generation: 2, scriptId: "a", source: String(repeating: "x", count: 2_097_153))
    }
    request.reply(.json(Data("5".utf8)))
    #expect(try await active.value.bytes == Data("5".utf8))
}

@Test("重复回调仅生效一次，同代次完成后拒绝复用 ID", .timeLimit(.minutes(1)))
func duplicateReply() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let first = Task { try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "1") }
    let old = try await nextEvent(stream)
    old.reply(.json(Data("1".utf8)))
    old.reply(.json(Data("1".utf8)))
    #expect(try await first.value.bytes == Data("1".utf8))
    await #expect(throws: SourceHostError.duplicateRequest) {
        try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "2")
    }
    let next = Task { try await host.evaluate(generation: 1, requestId: "new", expressionOrAction: "2") }
    let current = try await nextEvent(stream)
    old.reply(.failure(.hostUnavailable))
    await host.cancel(generation: 1, requestId: "r")
    current.reply(.json(Data("2".utf8)))
    #expect(try await next.value.bytes == Data("2".utf8))
}

@Test("完全丢失回调后超时重连，迟到成功和断连不污染新请求", .timeLimit(.minutes(1)))
func missingReply() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let lost = Task { try await host.evaluate(generation: 1, requestId: "lost", expressionOrAction: "1", timeout: 80) }
    let old = try await nextEvent(stream)
    await #expect(throws: SourceHostError.timeout) { try await lost.value }
    let next = Task { try await host.evaluate(generation: 1, requestId: "next", expressionOrAction: "2") }
    let current = try await nextEvent(stream)
    old.reply(.json(Data("1".utf8)))
    old.disconnect()
    current.reply(.json(Data("2".utf8)))
    #expect(try await next.value.bytes == Data("2".utf8))
}

@Test("成功与断连竞争只结束当前请求一次", .timeLimit(.minutes(1)))
func competingCallbacks() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let work = Task { try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "1") }
    let event = try await nextEvent(stream)
    event.reply(.json(Data("1".utf8)))
    event.disconnect()
    do {
        #expect(try await work.value.bytes == Data("1".utf8))
    } catch SourceHostError.hostUnavailable {}
}

@Test("任务取消与显式取消并发", .timeLimit(.minutes(1)))
func competingCancellation() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let next = Task { try await host.evaluate(generation: 1, requestId: "new", expressionOrAction: "2") }
    let current = try await nextEvent(stream)
    next.cancel()
    await host.cancel(generation: 1, requestId: "new")
    await #expect(throws: SourceHostError.cancelled) { try await next.value }
    current.reply(.json(Data("2".utf8)))
    await #expect(throws: SourceHostError.duplicateRequest) {
        try await host.evaluate(generation: 1, requestId: "new", expressionOrAction: "2")
    }
}

@Test("清理未结束时排队仍计时，权限错误阻止后续重连", .timeLimit(.minutes(1)))
func cleanupFailure() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let (gate, release) = AsyncStream<Void>.makeStream()
    defer { release.finish() }
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: {
            for await _ in gate { break }
            throw POSIXError(.EPERM)
        })
    }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let work = Task { try await host.evaluate(generation: 1, requestId: "r", expressionOrAction: "1") }
    _ = try await nextEvent(stream)
    await host.cancel(generation: 1, requestId: "r")
    await #expect(throws: SourceHostError.cancelled) { try await work.value }
    await #expect(throws: SourceHostError.timeout) {
        try await host.evaluate(generation: 1, requestId: "expired", expressionOrAction: "2", timeout: 50)
    }
    release.yield(())
    await #expect(throws: SourceHostError.terminationFailed) { try await host.ping() }
    await #expect(throws: SourceHostError.terminationFailed) { try await host.ping() }
    await #expect(throws: SourceHostError.terminationFailed) { try await host.unloadScript(generation: 1) }
}

@Test("显式卸载触发终止时等待退役结果，失败不能提前报告成功", .timeLimit(.minutes(1)))
func unloadDuringCleanup() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    let (gate, release) = AsyncStream<Void>.makeStream()
    defer { channel.finish(); release.finish() }
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: {
            for await _ in gate { break }
            throw POSIXError(.EPERM)
        })
    }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let work = Task { try await host.evaluateIsolated(generation: 1, requestId: "r", expressionOrAction: "1") }
    _ = try await nextEvent(stream)
    let unload = Task { try await host.unloadScript(generation: 1) }
    await #expect(throws: SourceHostError.superseded) { try await work.value }
    release.yield(())
    await #expect(throws: SourceHostError.terminationFailed) { try await unload.value }
}

@Test("大 JSON 的解析计入截止时间，后续请求独立派发", .timeLimit(.minutes(1)))
func parsingDeadline() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let data = Data(("[" + String(repeating: "0,", count: 450_000) + "0]").utf8)
    let work = Task { try await host.evaluate(generation: 1, requestId: "json", expressionOrAction: "1", timeout: 100) }
    let event = try await nextEvent(stream)
    event.reply(.json(data))
    let next = Task { try await host.evaluate(generation: 1, requestId: "small", expressionOrAction: "2", timeout: 500) }
    let current = try await nextEvent(stream)
    current.reply(.json(Data("2".utf8)))
    #expect(try await next.value.bytes == Data("2".utf8))
    await #expect(throws: SourceHostError.timeout) { try await work.value }
}

@Test("计时任务尚未运行时收到过期成功回调也必须超时", .timeLimit(.minutes(1)))
func lateSuccess() async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0, delayAfterReply: true) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    await #expect(throws: SourceHostError.timeout) {
        try await host.evaluate(generation: 1, requestId: "late", expressionOrAction: "1", timeout: 50)
    }
}

@Test("重载无响应时遵守原截止时间，不派发已过期表达式", .timeLimit(.minutes(1)))
func stalledRestore() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let connections = OSAllocatedUnfairLock(initialState: 0)
    let host = SourceHostSession { disconnect in
        let stall = connections.withLock { count in
            count += 1
            return count == 2
        }
        return ControlledHost(channel, disconnect, loadTiming: stall ? .stalled : .normal)
    }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let work = Task { try await host.evaluate(generation: 1, requestId: "a", expressionOrAction: "1") }
    let first = try await nextEvent(stream)
    first.disconnect()
    await #expect(throws: SourceHostError.hostUnavailable) { try await work.value }
    await #expect(throws: SourceHostError.timeout) {
        try await host.evaluate(generation: 1, requestId: "expired", expressionOrAction: "2", timeout: 80)
    }
    let next = Task { try await host.evaluate(generation: 1, requestId: "next", expressionOrAction: "3") }
    let current = try await nextEvent(stream)
    try #require(current.id == "next")
    current.reply(.json(Data("3".utf8)))
    #expect(try await next.value.bytes == Data("3".utf8))
    #expect(connections.withLock { $0 } == 3)
}

@Test("独立求值并发派发，单键取消保留连接和另外两个在途请求")
func isolatedSession() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    var work = [Task<Data, any Error>]()
    var pending = [Pending]()
    for id in ["A", "B", "C"] {
        work.append(Task {
            try await host.evaluateIsolated(generation: 1, requestId: id, expressionOrAction: "1").bytes
        })
        pending.append(try await nextEvent(stream))
    }
    await host.cancel(generation: 1, requestId: "A")
    let cancel = try await nextEvent(stream)
    #expect(cancel.id == "A" && cancel.instanceId == pending[0].instanceId)
    #expect(pending.allSatisfy { $0.instanceId == cancel.instanceId })
    cancel.reply(.done)
    pending[0].reply(.json(Data("0".utf8)))
    pending[2].reply(.json(Data("2".utf8)))
    pending[1].reply(.json(Data("1".utf8)))
    let first = work[0]
    await #expect(throws: SourceHostError.cancelled) { try await first.value }
    #expect(try await work[1].value == Data("1".utf8))
    #expect(try await work[2].value == Data("2".utf8))
    await #expect(throws: SourceHostError.duplicateRequest) {
        try await host.evaluate(generation: 1, requestId: "A", expressionOrAction: "2")
    }
}

@Test("独立求值回包实例不符时终止旧连接，不重放同连接上的同步命令")
func isolatedInstanceMismatch() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "let n = 0")
    let a = Task { try await host.evaluateIsolated(generation: 1, requestId: "A", expressionOrAction: "1") }
    let pending = try await nextEvent(stream)
    let b = Task { try await host.evaluate(generation: 1, requestId: "B", expressionOrAction: "++n") }
    let sync = try await nextEvent(stream)
    pending.respond(.success(HostReply(generation: 1, requestId: "A", instanceId: "其他实例", result: .json(Data("1".utf8)))))
    await #expect(throws: SourceHostError.instanceMismatch) { try await a.value }
    await #expect(throws: SourceHostError.hostUnavailable) { try await b.value }
    sync.reply(.json(Data("1".utf8)))
    let fresh = Task { try await host.evaluateIsolated(generation: 1, requestId: "C", expressionOrAction: "n") }
    let event = try await nextEvent(stream)
    #expect(event.id == "C" && event.instanceId != pending.instanceId)
    event.reply(.json(Data("0".utf8)))
    #expect(try await fresh.value.bytes == Data("0".utf8))
}

@Test("旧宿主不确认卸载时有界终止，换代尚在等待清理时仍可显式卸载", arguments: [false, true])
func boundedUnload(replace: Bool) async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    let (events, unloads) = AsyncStream<UInt64>.makeStream()
    let (terminations, terminated) = AsyncStream<Bool>.makeStream()
    defer { channel.finish(); unloads.finish(); terminated.finish() }
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { terminated.yield(true) }, loadTiming: .stallUnload(unloads))
    }
    try await host.loadScript(generation: 1, scriptId: "first", source: "1")
    let task = Task {
        if replace { try await host.loadScript(generation: 2, scriptId: "second", source: "2") }
        else { try await host.unloadScript(generation: 1) }
    }
    #expect(try await nextEvent(events) == 1)
    if replace { try await host.unloadScript(generation: 2) }
    await #expect(throws: replace ? SourceHostError.superseded : SourceHostError.timeout) { try await task.value }
    #expect(try await nextEvent(terminations))
}

@Test("宿主先报超时也需确认清理，错误实例回执使连接失效且不会重放同步命令")
func invalidCleanupReply() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let a = Task { try await host.evaluateIsolated(generation: 1, requestId: "A", expressionOrAction: "1") }
    let initial = try await nextEvent(stream)
    initial.reply(.failure(.timeout))
    await #expect(throws: SourceHostError.timeout) { try await a.value }
    let cancel = try await nextEvent(stream)
    #expect(cancel.id == "A" && cancel.instanceId == initial.instanceId)
    let b = Task { try await host.evaluate(generation: 1, requestId: "B", expressionOrAction: "2") }
    let synchronous = try await nextEvent(stream)
    cancel.respond(.success(HostReply(generation: 1, requestId: "A", instanceId: "错误实例", result: .done)))
    await #expect(throws: SourceHostError.hostUnavailable) { try await b.value }
    let c = Task { try await host.evaluate(generation: 1, requestId: "C", expressionOrAction: "3") }
    let fresh = try await nextEvent(stream)
    #expect(fresh.id == "C" && fresh.instanceId != initial.instanceId)
    cancel.reply(.done)
    synchronous.reply(.json(Data("2".utf8)))
    fresh.reply(.json(Data("3".utf8)))
    #expect(try await c.value.bytes == Data("3".utf8))
}

@Test("完全空闲时已取消的调用者也不能遗留旧宿主", arguments: [false, true])
func cancelledIdleHost(replace: Bool) async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    let (terminations, terminated) = AsyncStream<Bool>.makeStream()
    defer { channel.finish(); terminated.finish() }
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { terminated.yield(true) })
    }
    try await host.loadScript(generation: 1, scriptId: "old", source: "1")
    let cancelled = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        if replace { try await host.loadScript(generation: 2, scriptId: "next", source: "2") }
        else { try await host.unloadScript(generation: 1) }
    }
    await #expect(throws: SourceHostError.cancelled) { try await cancelled.value }
    #expect(try await nextEvent(terminations))
    try await host.loadScript(generation: 3, scriptId: "fresh", source: "3")
}

@Test("空闲卸载超时后若终止失败仍返回 terminationFailed", .timeLimit(.minutes(1)))
func idleUnloadTimeoutTerminationFailure() async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    let (events, unloads) = AsyncStream<UInt64>.makeStream()
    defer { channel.finish(); unloads.finish() }
    let host = SourceHostSession {
        ControlledHost(channel, $0, cleanup: { throw POSIXError(.EPERM) }, loadTiming: .stallUnload(unloads))
    }
    try await host.loadScript(generation: 1, scriptId: "old", source: "1")
    let unload = Task { try await host.unloadScript(generation: 1) }
    #expect(try await nextEvent(events) == 1)
    // 卸载超时触发异步终止并以 EPERM 失败时，显式卸载必须返回 terminationFailed。
    await #expect(throws: SourceHostError.terminationFailed) { try await unload.value }
}

@Test("C06 平台握手与隐式重连均先登记新 PID 并拒绝不同的宿主")
func c06ProbeMismatch() async throws {
    let (_, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    await #expect(throws: SourceHostError.instanceMismatch) {
        try await host.pingForProbe(expecting: getpid())
    }
    await #expect(throws: SourceHostError.instanceMismatch) {
        try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    }
    await host.endProbe()
    #expect(try await host.ping() == getpid() + 1)
}

@Test("C06 同代两千次托管求值两端只保留水位，拒绝旧号、当前号及任意字符串重放")
func c06BoundedReplay() async throws {
    let (stream, channel) = AsyncStream<Pending>.makeStream()
    defer { channel.finish() }
    let host = SourceHostSession { ControlledHost(channel, $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "1")
    let server = Task {
        let engine = SourceHostEngine()
        #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "1")) == .done)
        func run(_ id: String) -> HostResult {
            engine.perform(.evaluate(generation: 1, requestId: id, expressionOrAction: "1", timeout: 500))
        }
        var count = 0
        for await pending in stream {
            count += 1
            #expect(pending.id == "lx:\(count)")
            pending.reply(run(pending.id))
            if count == 2000 { break }
        }
        #expect(engine.retainedRequestIDCount == 1)
        for id in ["lx:1", "lx:2000"] {
            #expect(run(id) == .failure(.duplicateRequest))
            let isolated: HostResult = await withCheckedContinuation { continuation in
                engine.startIsolated(.evaluate(generation: 1, requestId: id, expressionOrAction: "1", timeout: 500)) {
                    continuation.resume(returning: $0)
                }
            }
            #expect(isolated == .failure(.duplicateRequest))
        }
        #expect(run("r") == .json(Data("1".utf8)))
        #expect(run("r") == .failure(.duplicateRequest))
    }
    for _ in 1...2000 {
        let value = try await host.evaluateManaged(generation: 1, expressionOrAction: "1", timeout: 2000)
        #expect(value.bytes == Data("1".utf8))
    }
    await server.value
    #expect(await host.retainedRequestIDCount == 1)
    for id in ["lx:1", "lx:2000"] {
        await #expect(throws: SourceHostError.duplicateRequest) {
            try await host.evaluateIsolated(generation: 1, requestId: id, expressionOrAction: "2")
        }
    }
    var ids = HostRequestIDs()
    for n in 0..<HostRequestIDs.opaqueLimit { try ids.admit("r\(n)") }
    #expect(throws: SourceHostError.invalidRequest) { try ids.admit("overflow") }
    #expect(throws: SourceHostError.duplicateRequest) { try ids.admit("r0") }
    try ids.admit("lx:1")
    #expect(ids.retainedCount == HostRequestIDs.opaqueLimit + 1)
}

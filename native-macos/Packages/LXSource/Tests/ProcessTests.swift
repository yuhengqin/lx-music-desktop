import Foundation

#if SWIFT_PACKAGE
import Testing
import os
@_spi(HostCheck) @testable import LXSource

/// SwiftPM 测试包不嵌入 XPC。用相同命令和引擎，换成管道传输以测试真正的进程退出。
private final class ProcessHost: HostConnection {
    private let child = Process()
    private let input = Pipe()
    private let output = Pipe()
    // 模拟 XPC 的逐调用回执。求值和取消即使同键也能乱序返回。
    private let replies = OSAllocatedUnfairLock(initialState: [String: HostCallback]())
    private var peer: HostProcess?

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        guard child.processIdentifier == pid, let current = try HostProcess.lookup(pid),
              current.startTime == startTime, peer == nil || peer == current else { throw SourceHostError.hostUnavailable }
        peer = current
        return current
    }

    init(executable: URL, disconnected: @escaping DisconnectHandler) {
        child.executableURL = executable
        child.standardInput = input
        child.standardOutput = output
        child.terminationHandler = { _ in disconnected() }
        do { try child.run() } catch { Issue.record(error); return }
        DispatchQueue(label: "com.lxmusic.test.pipe").async { [reader = output.fileHandleForReading, replies] in
            var buffer = Data()
            while true {
                let chunk = reader.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let end = buffer.firstIndex(of: 10) {
                    let line = buffer[..<end]
                    defer { buffer.removeSubrange(...end) }
                    guard let separator = line.firstIndex(of: 32) else { Issue.record("回执缺少标识"); continue }
                    let token = String(decoding: line[..<separator], as: UTF8.self)
                    guard let reply = replies.withLock({ $0.removeValue(forKey: token) }) else {
                        Issue.record("未知或重复的辅助进程回执")
                        continue
                    }
                    guard let data = Data(base64Encoded: line[(separator + 1)...]),
                          let result = try? PropertyListDecoder().decode(HostReply.self, from: data)
                    else { reply(.failure(.invalidResponse)); continue }
                    reply(.success(result))
                }
            }
            let remaining = replies.withLock { pending in
                defer { pending.removeAll() }
                return Array(pending.values)
            }
            for reply in remaining { reply(.failure(.hostUnavailable)) }
        }
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        guard child.isRunning else { return reply(.failure(.hostUnavailable)) }
        let token = UUID().uuidString
        replies.withLock { $0[token] = reply }
        do {
            var message = Data((token + " ").utf8)
            message.append(try PropertyListEncoder().encode(request).base64EncodedData())
            message.append(10)
            try input.fileHandleForWriting.write(contentsOf: message)
        } catch {
            Issue.record(error)
            replies.withLock { $0.removeValue(forKey: token) }?(.failure(.hostUnavailable))
        }
    }

    func revokeHTTP() {} // 此替身没有反向通道。

    func invalidate() -> HostCleanup? {
        try? input.fileHandleForWriting.close()
        guard let peer else { return nil }
        return { try await peer.terminate() }
    }

    deinit { try? input.fileHandleForWriting.close() }
}

@Test("辅助进程执行死循环，超时、定向取消、主动强杀后自动重载脚本", .timeLimit(.minutes(1)))
func processRecovery() async throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: directory) }
    let executable = directory.appendingPathComponent("test-host")
    let compiler = Process()
    compiler.executableURL = URL(filePath: "/usr/bin/swiftc")
    let sources = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Sources")
    let network = sources.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("LXNetwork/Sources")
    compiler.arguments = [
        "-package-name", "LXMusicPackages", "-D", "LX_PIPE_TEST", network.appendingPathComponent("RequestGuard.swift").path,
        network.appendingPathComponent("ScriptHTTPRequest.swift").path,
        "-swift-version", "6", "-warnings-as-errors", "-parse-as-library",
        sources.appendingPathComponent("SourceHostProtocol.swift").path,
        sources.deletingLastPathComponent().appendingPathComponent("Host/SourceHostEngine.swift").path, #filePath, "-o", executable.path,
    ]
    try compiler.run()
    let deadline = ContinuousClock.now + .seconds(30)
    while compiler.isRunning {
        guard ContinuousClock.now < deadline else {
            compiler.terminate()
            throw POSIXError(.ETIMEDOUT)
        }
        try await Task.sleep(for: .milliseconds(20))
    }
    try #require(compiler.terminationStatus == 0)

    let host = SourceHostSession { ProcessHost(executable: executable, disconnected: $0) }
    try await host.loadScript(generation: 1, scriptId: "a", source: "let n = 41")
    let first = try await host.ping()
    let start = ContinuousClock.now
    await #expect(throws: SourceHostError.timeout) {
        try await host.evaluate(generation: 1, requestId: "loop", expressionOrAction: "n=0; while(true){}", timeout: 300)
    }
    let elapsed = start.duration(to: .now)
    #expect(elapsed >= .milliseconds(280) && elapsed < .seconds(3))
    let answer = try await host.evaluate(generation: 1, requestId: "afterTimeout", expressionOrAction: "n+1")
    #expect(answer.bytes == Data("42".utf8))
    let second = try await host.ping()
    #expect(second != first)
    #expect(kill(first, 0) == -1 && errno == ESRCH)

    let cancelTarget = try #require(try HostProcess.lookup(second))
    // 模拟旧身份指向已被复用的 PID，绝不能杀死当前辅助进程。
    let stale = HostProcess(pid: second, startTime: cancelTarget.startTime - 1)
    try await stale.terminate()
    #expect(try await host.ping() == second)
    let cancelCPU = try cancelTarget.userTime()
    let loop = Task {
        try await host.evaluate(generation: 1, requestId: "cancel", expressionOrAction: "while(true){}")
    }
    try await cancelTarget.waitForExecution(since: cancelCPU)
    let other = Task {
        try await host.evaluate(generation: 1, requestId: "other", expressionOrAction: "n")
    }
    await host.cancel(generation: 1, requestId: "cancel")
    await #expect(throws: SourceHostError.cancelled) { try await loop.value }
    #expect(try await other.value.bytes == Data("41".utf8))
    let third = try await host.ping()
    #expect(second != third)

    let crashTarget = try #require(try HostProcess.lookup(third))
    let crashCPU = try crashTarget.userTime()
    let pending = Task {
        try await host.evaluate(generation: 1, requestId: "crash", expressionOrAction: "while(true){}")
    }
    try await crashTarget.waitForExecution(since: crashCPU)
    let queued = (1...2).map { id in
        Task { try await host.evaluate(generation: 1, requestId: "queued-\(id)", expressionOrAction: "n") }
    }
    try await crashTarget.terminate()
    for request in queued {
        #expect(try await request.value.bytes == Data("41".utf8))
    }
    await #expect(throws: SourceHostError.hostUnavailable) { try await pending.value }
    let recovered = try await host.evaluate(generation: 1, requestId: "afterCrash", expressionOrAction: "n")
    #expect(recovered.bytes == Data("41".utf8))
    let fourth = try await host.ping()
    #expect(fourth != third)
    print("辅助进程超时 \(elapsed)，PID \(first) → \(second) → \(third) → \(fourth)")
    try await host.unloadScript(generation: 1)

    let loadingTarget = try #require(try HostProcess.lookup(fourth))
    let loadCPU = try loadingTarget.userTime()
    let loading = Task { try await host.loadScript(generation: 2, scriptId: "loop", source: "while(true){}") }
    try await loadingTarget.waitForExecution(since: loadCPU)
    loading.cancel()
    await #expect(throws: SourceHostError.cancelled) { try await loading.value }
    try await host.loadScript(generation: 3, scriptId: "clean", source: "let n = 42")
    #expect(try HostProcess.lookup(fourth) != loadingTarget)
    try await checkConcurrentCancellation(host, directory: directory)
    // 定时器进入死循环后，独立 VM 能先报告超时，但退役工作无法在该线程执行。
    let blocked = try await host.checkedPeer()
    let stuck = Task {
        try await host.evaluateIsolated(generation: 3, requestId: "blocked",
            expressionOrAction: "new Promise(() => setTimeout(() => { entered(); while (true) {} }, 1))", timeout: 400)
    }
    await #expect(throws: SourceHostError.timeout) { try await stuck.value }
    try #require(FileManager.default.fileExists(atPath: directory.appendingPathComponent("entered-blocked").path))
    let retirement = ContinuousClock.now
    while try HostProcess.lookup(blocked.pid) == blocked && retirement.duration(to: .now) < .seconds(2) {
        try await Task.sleep(for: .milliseconds(10))
    }
    try #require(try HostProcess.lookup(blocked.pid) != blocked)
    #expect(retirement.duration(to: .now) >= .milliseconds(350))
    print("独立 VM 卡死后旧进程退出耗时 \(retirement.duration(to: .now))")
    let restored = try await host.evaluate(generation: 3, requestId: "restored", expressionOrAction: "n")
    #expect(restored.bytes == Data("42".utf8))
    #expect(try await host.ping() != blocked.pid)
    try await host.unloadScript(generation: 3)
}

// 同一串行入口接收所有命令，等待 A 真正挂起、B 已进入计算或已排入共享 VM 后才取消。
private func checkConcurrentCancellation(_ host: SourceHostSession, directory: URL) async throws {
    func waitForMarker(_ name: String) async throws {
        let marker = directory.appendingPathComponent(name)
        let deadline = ContinuousClock.now + .seconds(3)
        while !FileManager.default.fileExists(atPath: marker.path) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        try #require(FileManager.default.fileExists(atPath: marker.path))
    }
    let peer = try await host.checkedPeer()
    for mode in ["isolated", "shared"] {
        let a = "A-\(mode)", b = "B-\(mode)"
        let waiting = Task {
            try await host.evaluateIsolated(generation: 3, requestId: a,
                expressionOrAction: "new Promise(() => setTimeout(entered, 0))")
        }
        try await waitForMarker("entered-\(a)")
        let busy = Task {
            let compute = "(() => { const end = Date.now() + 800; while (Date.now() < end) {} return n })()"
            if mode == "shared" {
                return try await host.evaluate(generation: 3, requestId: b, expressionOrAction: compute)
            }
            return try await host.evaluateIsolated(generation: 3, requestId: b, expressionOrAction: "entered(); " + compute)
        }
        try await waitForMarker(mode == "shared" ? "queued-\(b)" : "entered-\(b)")
        let start = ContinuousClock.now
        await host.cancel(generation: 3, requestId: a)
        await #expect(throws: SourceHostError.cancelled) { try await waiting.value }
        let concurrent = Task {
            try await host.evaluateIsolated(generation: 3, requestId: "C-\(mode)", expressionOrAction: "n+1")
        }
        try await waitForMarker("cleaned-\(a)")
        let elapsed = start.duration(to: .now)
        #expect(elapsed < .milliseconds(500))
        #expect(try await concurrent.value.bytes == Data("43".utf8))
        #expect(try await busy.value.bytes == Data("42".utf8))
        #expect(try await host.checkedPeer() == peer)
        print("B (\(mode)) 同步计算 800 ms，A 退役耗时 \(elapsed)，B、C 完成，PID \(peer.pid)")
    }
}
#else
import JavaScriptCore

@main
enum TestHost {
    static func main() throws {
        let engine = SourceHostEngine()
        var binding = HostBinding(instanceId: UUID().uuidString)
        while let line = readLine(), let separator = line.firstIndex(of: " "),
              let data = Data(base64Encoded: String(line[line.index(after: separator)...])) {
            let token = String(line[..<separator])
            let request = try PropertyListDecoder().decode(HostRequest.self, from: data)
            let result = binding.respond(to: request) { command in
                if case .evaluate = command { return .done }
                return engine.perform(command)
            }
            guard result.result == .done, case .evaluate(let generation, let id, _, _) = request.command else {
                write(token, result)
                continue
            }
            let respond: @Sendable (HostResult) -> Void = { outcome in
                write(token, HostReply(generation: generation, requestId: id, instanceId: result.instanceId, result: outcome))
            }
            switch request.mode {
            case .isolated:
                engine.startIsolated(request.command, install: { context, _ in
                    let entered: @convention(block) () -> Void = { mark("entered-\(id)") }
                    context.setObject(entered, forKeyedSubscript: "entered" as NSString)
                }, completion: respond)
            case .regular:
                engine.enqueueShared(request.command, completion: respond)
                if id == "B-shared" { mark("queued-\(id)") }
            case .cancel:
                engine.cancelIsolated(generation: generation, requestId: id) {
                    mark("cleaned-\(id)")
                    write(token, result)
                }
            }
        }
    }

    private static func mark(_ name: String) {
        let path = URL(filePath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent(name).path
        guard FileManager.default.createFile(atPath: path, contents: nil) else { exit(EXIT_FAILURE) }
    }

    private static let outputLock = NSLock()

    private static func write(_ token: String, _ result: HostReply) {
        do {
            var data = Data((token + " ").utf8)
            data.append(try PropertyListEncoder().encode(result).base64EncodedData())
            data.append(10)
            try outputLock.withLock { try FileHandle.standardOutput.write(contentsOf: data) }
        } catch {
            exit(EXIT_FAILURE)
        }
    }
}
#endif

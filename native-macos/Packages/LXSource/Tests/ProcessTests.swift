import Foundation

#if SWIFT_PACKAGE
import Testing
@_spi(HostCheck) @testable import LXSource

/// SwiftPM 测试包不嵌入 XPC。用相同命令和引擎，换成管道传输以测试真正的进程退出。
private final class ProcessHost: HostConnection {
    private let child = Process()
    private let input = Pipe()
    private let output = Pipe()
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
        do { try child.run() } catch { Issue.record(error) }
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        guard child.isRunning else { return reply(.failure(.hostUnavailable)) }
        do {
            var message = try PropertyListEncoder().encode(request).base64EncodedData()
            message.append(10)
            try input.fileHandleForWriting.write(contentsOf: message)
        } catch {
            Issue.record(error)
            return reply(.failure(.hostUnavailable))
        }
        DispatchQueue.global().async { [reader = output.fileHandleForReading] in
            var line = Data()
            while line.last != 10 {
                let chunk = reader.availableData
                if chunk.isEmpty { return reply(.failure(.hostUnavailable)) }
                line.append(chunk)
            }
            guard let data = Data(base64Encoded: line.dropLast()),
                  let result = try? PropertyListDecoder().decode(HostReply.self, from: data)
            else { return reply(.failure(.invalidResponse)) }
            reply(.success(result))
        }
    }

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
    compiler.arguments = [
        "-swift-version", "6", "-warnings-as-errors", "-parse-as-library",
        sources.appendingPathComponent("SourceHostProtocol.swift").path,
        sources.appendingPathComponent("SourceHostEngine.swift").path, #filePath, "-o", executable.path,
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
    try await host.unloadScript(generation: 3)
}
#else
@main
enum TestHost {
    static func main() throws {
        let engine = SourceHostEngine()
        var binding = HostBinding(instanceId: UUID().uuidString)
        while let line = readLine(), let data = Data(base64Encoded: line) {
            let request = try PropertyListDecoder().decode(HostRequest.self, from: data)
            let result = binding.respond(to: request, execute: engine.perform)
            var response = try PropertyListEncoder().encode(result).base64EncodedData()
            response.append(10)
            try FileHandle.standardOutput.write(contentsOf: response)
        }
    }
}
#endif

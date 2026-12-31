import Foundation
import LXNetwork
import LXDomain
@_spi(HostCheck) import LXSource
import os

// 真实 XPC 往返使用内存应答，只有主程序能产生此次随机值。
private final class CheckHTTP: ScriptRequestExecutor {
    let marker = UUID().uuidString
    let pending = OSAllocatedUnfairLock(initialState: false)
    let computing = OSAllocatedUnfairLock(initialState: false)

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        switch request.url {
        case "https://source.example.invalid/wait":
            pending.withLock { $0 = true }
            return { [self] in pending.withLock { $0 = false } }
        case "https://source.example.invalid/check":
            computing.withLock { $0 = true }
            completion(.success(ScriptHTTPResponse(statusCode: 200, statusMessage: "OK",
                                                  headers: [:], raw: Data(marker.utf8))))
        default: completion(.failure(.invalidURL))
        }
        return {}
    }
}

private struct CheckFailed: Error {
    let stage: String
}

private func expect(_ error: SourceHostError, operation: () async throws -> Void) async throws {
    do {
        try await operation()
        throw CheckFailed(stage: "未收到预期错误 \(error)")
    } catch let actual as SourceHostError where actual == error {}
}

private func checkPlatformBridge(peer: HostProcess, transport: CheckHTTP) async throws {
    let bridge = SourceHostSession.platformForCheck
    let html = #"<script>var global={name:"对照",specialid:42,songcount:0};global.data=[];</script>"#
    let ordinary = PlatformBridgeInvocation(platform: .kg, operation: "specialHTML", payload: try JSONEncoder().encode(html))
    let large = html.replacingOccurrences(of: "</script>", with: String(repeating: "total+=1;", count: 40_000) + "</script>")
    let longer = PlatformBridgeInvocation(platform: .kg, operation: "specialHTML", payload: try JSONEncoder().encode(large))
    let response = try await bridge.invoke(ordinary)
    guard case .string("对照") = try LegacyJSON(response)["name"]?.value,
          try await bridge.checkedPeer() == peer else { throw CheckFailed(stage: "平台桥接与宿主身份") }
    for cancel in [true, false] {
        let task = Task { try await bridge.platformBridge(longer, timeout: cancel ? 20_000 : 20) }
        let deadline = ContinuousClock.now + .seconds(1)
        while !(await bridge.platformBridgeInFlight), ContinuousClock.now < deadline { await Task.yield() }
        guard await bridge.platformBridgeInFlight else { throw CheckFailed(stage: "未观察到在途平台命令") }
        if cancel { task.cancel() }
        do {
            _ = try await task.value
            throw CheckFailed(stage: "在途平台命令应取消或超时")
        } catch is CancellationError where cancel {
        } catch PlatformError.timeout where !cancel {}
        guard try await bridge.invoke(ordinary) == response, try await bridge.checkedPeer() == peer,
              transport.pending.withLock({ $0 }) else { throw CheckFailed(stage: "平台取消或超时中断音源会话") }
    }
    print("平台桥接、在途取消、超时和再次请求通过，音源请求未中断，宿主 PID \(peer.pid) 不变")
}

func checkSourceHost() async -> Never {
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { fail("XPC 自检超过 60 秒") }
    let transport = CheckHTTP()
    let host = SourceHostSession(executor: transport)
    func evaluate(_ text: String, timeout: Int = 20_000) async throws -> String {
        let result = try await host.evaluate(
            generation: 2, requestId: UUID().uuidString, expressionOrAction: text, timeout: timeout
        )
        return String(decoding: result.bytes, as: UTF8.self)
    }

    do {
        let original = try await host.checkedPeer()
        let first = original.pid
        print("主程序 PID \(getpid())，XPC 宿主 PID \(first)")
        try await expect(.syntaxError) {
            try await host.loadScript(generation: 1, scriptId: "bad", source: "const = ;")
        }
        try await host.loadScript(generation: 2, scriptId: "test", source: "let n = 40;")
        try await expect(.scriptException) { _ = try await evaluate("throw new Error('test')") }
        guard try await evaluate("({answer: n+2})") == #"{"answer":42}"#,
              try await host.ping() == first else { throw CheckFailed(stage: "异常后继续执行") }

        let id = UUID()
        let probe = URL(filePath: "/private/tmp/LXSourceProbe-\(id.uuidString)")
        try Data("synthetic".utf8).write(to: probe, options: .withoutOverwriting)
        defer { try? FileManager.default.removeItem(at: probe) }
        guard try Data(contentsOf: probe) == Data("synthetic".utf8) else { throw CheckFailed(stage: "主程序读取探针") }
        let denied = try await host.checkSandbox(id)
        guard denied == EPERM || denied == EACCES, try await host.ping() == first else {
            throw CheckFailed(stage: "操作系统沙盒拒绝读取探针")
        }
        print("主程序可读，XPC 服务只读 open 被系统拒绝，errno=\(denied)")
        let path = String(decoding: try JSONEncoder().encode(probe.path), as: UTF8.self)
        let isolated = try await evaluate("""
            (() => {
              const names = ['require','process','fetch','XMLHttpRequest','WebSocket','FileManager',
                'ObjC','URLSession','NSFileManager','NSProcessInfo','SecItemCopyMatching','utility','Buffer','WebAssembly'];
              if (!names.every(k => typeof globalThis[k] === 'undefined')) return false;
              const binding = Object.getOwnPropertyDescriptor(globalThis, 'lx');
              if (!binding || binding.writable !== false || binding.configurable || !binding.value) return false;
              const frozenObject = obj => obj && typeof obj === 'object' && Object.isFrozen(obj);
              const frozenKeys = (obj, keys) => frozenObject(obj) && Reflect.ownKeys(obj).length === keys.length
                && keys.every(key => {
                  const field = Object.getOwnPropertyDescriptor(obj, key);
                  return field?.enumerable && field.writable === false;
                });
              const groups = ['crypto','buffer','zlib'];
              if (!frozenKeys(lx, ['utils','request']) || typeof lx.request !== 'function' || !frozenKeys(lx.utils, groups)
                || !groups.every(k => frozenObject(lx.utils[k]))) return false;
              if (typeof setTimeout !== 'function' || typeof clearTimeout !== 'function') return false;
              try { setTimeout('0', 0); return false } catch (e) { if (!(e instanceof TypeError)) return false }
              const ids = [];
              try {
                for (let i = 0; i < 1024; i++) ids.push(setTimeout(() => {}, 60000));
                try { ids.push(setTimeout(() => {}, 60000)); return false }
                catch (e) { if (!(e instanceof RangeError)) return false }
                clearTimeout(ids.pop());
                ids.push(setTimeout(() => {}, 60000));
              } finally { ids.forEach(clearTimeout) }
              try { require('fs').readFileSync(\(path)); return false } catch {}
              try { void process.env.LX_SOURCE_PROBE; return false } catch {}
              try { ObjC.import('Foundation'); return false } catch {}
              return true;
            })()
            """)
        guard isolated == "true" else { throw CheckFailed(stage: "脚本隔离") }
        print("语法错误、运行期异常、JSON 和隔离探针通过")
        let script = """
            (async () => {
              await Promise.resolve()
              return new Promise((resolve, reject) => lx.request('https://source.example.invalid/check', {},
                (err, resp, body) => err ? reject(err) : resolve(body)))
            })()
            """
        let wait = script.replacingOccurrences(of: "/check", with: "/wait")
        let waiting = Task { try await host.evaluateIsolated(generation: 2, requestId: "A", expressionOrAction: wait) }
        let deadline = ContinuousClock.now + .seconds(3)
        while !transport.pending.withLock({ $0 }) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard transport.pending.withLock({ $0 }) else { throw CheckFailed(stage: "反向请求未到达主程序") }
        try await checkPlatformBridge(peer: original, transport: transport)
        // 用 B 的反向请求确认其已进入同步阶段，保持串行 XPC 入口可接收 A 的取消。
        let busy = Task {
            try await host.evaluateIsolated(generation: 2, requestId: "B", expressionOrAction: """
                new Promise((resolve, reject) => {
                  lx.request('https://source.example.invalid/check', {},
                    (err, resp, body) => err ? reject(err) : resolve(body))
                  const end = Date.now() + 800
                  while (Date.now() < end) {}
                })
                """)
        }
        let running = ContinuousClock.now + .seconds(3)
        while !transport.computing.withLock({ $0 }) && ContinuousClock.now < running {
            try await Task.sleep(for: .milliseconds(5))
        }
        guard transport.computing.withLock({ $0 }) else { throw CheckFailed(stage: "B 未进入同步计算") }
        await host.cancel(generation: 2, requestId: "A")
        try await expect(.cancelled) { _ = try await waiting.value }
        let answer = try await host.evaluateIsolated(generation: 2, requestId: "C", expressionOrAction: script)
        let expected = try JSONEncoder().encode(transport.marker)
        guard !transport.pending.withLock({ $0 }), answer.bytes == expected,
              try await busy.value.bytes == expected, try await host.checkedPeer() == original
        else { throw CheckFailed(stage: "反向 HTTP 或独立取消") }
        print("反向 HTTP、B 同步计算 800 ms 期间跨 await 取消 A、B 和 C 同宿主完成")
        let start = ContinuousClock.now
        try await expect(.timeout) { _ = try await evaluate("n = 0; while (true) {}", timeout: 300) }
        let elapsed = start.duration(to: .now)
        guard elapsed >= .milliseconds(300), elapsed < .seconds(3) else {
            throw CheckFailed(stage: "300 ms 超时实测 \(elapsed)")
        }
        guard try await evaluate("n + 2") == "42" else { throw CheckFailed(stage: "超时恢复") }
        let replacement = try await host.checkedPeer()
        let second = replacement.pid
        guard second != first, try HostProcess.lookup(first) != original else {
            throw CheckFailed(stage: "超时后旧宿主未退出")
        }
        print("300 ms 超时实测 \(elapsed)，宿主 PID \(first) → \(second)")

        let cpu = try replacement.userTime()
        let pending = Task { try await evaluate("while (true) {}") }
        try await replacement.waitForExecution(since: cpu)
        try await replacement.terminate()
        try await expect(.hostUnavailable) { _ = try await pending.value }
        guard try await evaluate("n") == "40" else { throw CheckFailed(stage: "崩溃恢复") }
        let third = try await host.ping()
        guard third != second, try HostProcess.lookup(second) != replacement else { throw CheckFailed(stage: "强杀后 PID 未变化") }
        print("SIGKILL 后收到 hostUnavailable，宿主 PID \(second) → \(third)")
        try await host.loadScript(generation: 3, scriptId: "test", source: "let fresh = typeof n;")
        let clean = try await host.evaluate(generation: 3, requestId: "check", expressionOrAction: "fresh")
        guard clean.bytes == Data(#""undefined""#.utf8) else { throw CheckFailed(stage: "代次切换") }
        try await host.unloadScript(generation: 3)
        try await expect(.superseded) {
            _ = try await host.evaluate(generation: 3, requestId: "old", expressionOrAction: "1")
        }
        print("代次切换、卸载通过")
        try await checkManagedAlerts()
    } catch {
        try? await Task.sleep(for: .milliseconds(100))
        fail("XPC 自检失败，\(error)")
    }
    exit(EXIT_SUCCESS)
}

private func checkManagedAlerts() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: root) }
    let manager = try SourceManager(directory: root.appendingPathComponent("Sources"))
    let file = root.appendingPathComponent("test.js")
    try Data("""
        /** @name 提醒探针 */
        lx.on("request", async () => {
          try { await lx.send("updateAlert", {log:"one"}) }
          catch { return 'https://media.example.invalid/repeated' }
          return 'https://media.example.invalid/first'
        })
        lx.send("inited",{sources:{kw:{type:'music',actions:['musicUrl'],qualitys:['128k']}}})
        throw new Error("late")
        """.utf8).write(to: file)
    let script = try await manager.importScript(.local(file))
    let track = try LegacyJSON(Data(#"{"source":"kw","id":"kw_6","meta":{"songId":"6"}}"#.utf8))
    func verify(_ path: String) async throws {
        let result = try await manager.request(musicInfo: track, action: .musicUrl, quality: .k128, accountScope: "probe")
        guard result.outcome == .musicUrl(url: "https://media.example.invalid/" + path),
              await manager.updateAlert?.log == "one" else { throw CheckFailed(stage: "更新提醒跨请求裁决 " + path) }
    }
    try await manager.enable(id: script.id)
    try await verify("first")
    try await verify("repeated")
    let peer = try await SourceHostSession.shared.checkedPeer()
    try await peer.terminate()
    let replacement = try await SourceHostSession.shared.checkedPeer()
    guard peer != replacement else { throw CheckFailed(stage: "更新提醒断线重连") }
    try await verify("repeated")
    try await manager.enable(id: script.id)
    try await verify("first")
    try await manager.disable()
    print("初始化后异常、跨动作与重连提醒去重、换代恢复通过")
}

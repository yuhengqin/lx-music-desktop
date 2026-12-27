import Foundation
@_spi(HostCheck) import LXSource

private struct CheckFailed: Error {
    let stage: String
}

private func expect(_ error: SourceHostError, operation: () async throws -> Void) async throws {
    do {
        try await operation()
        throw CheckFailed(stage: "未收到预期错误 \(error)")
    } catch let actual as SourceHostError where actual == error {}
}

func checkSourceHost() async -> Never {
    DispatchQueue.global().asyncAfter(deadline: .now() + 60) { fail("XPC 自检超过 60 秒") }
    let host = SourceHostSession.shared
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
                'ObjC','URLSession','NSFileManager','NSProcessInfo','SecItemCopyMatching','utility','Buffer'];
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
              if (!frozenKeys(lx, ['utils']) || !frozenKeys(lx.utils, groups)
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
    } catch {
        try? await Task.sleep(for: .milliseconds(100))
        fail("XPC 自检失败，\(error)")
    }
    exit(EXIT_SUCCESS)
}

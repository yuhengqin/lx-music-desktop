import Foundation
import JavaScriptCore
import LXNetwork
import os

/// 只在平台宿主和测试中构造。队列只传递纯值，每次计算独占上下文，离开队列前销毁。
public final class PlatformJSEngine: PlatformJSBridge, Sendable {
    private typealias Completion = CheckedContinuation<Result<Data, any Error>, Never>
    private let queue: DispatchQueue
    private let didEnqueue: (@Sendable () -> Void)?
    private let byteLimit: Int

    public convenience init(byteLimit: Int = 1024 * 1024) {
        self.init(byteLimit: byteLimit, target: nil, didEnqueue: nil)
    }

    // 测试可暂停目标队列并观察入队时刻，实际执行始终经过独占串行队列。
    init(byteLimit: Int, target: DispatchQueue?, didEnqueue: (@Sendable () -> Void)?) {
        queue = DispatchQueue(label: "lx.platform.javascript", target: target)
        self.didEnqueue = didEnqueue
        self.byteLimit = byteLimit
    }

    public func invoke(_ invocation: PlatformBridgeInvocation) async throws -> Data {
        try Task.checkCancellation()
        guard invocation.payload.count <= byteLimit, invocation.operation.utf8.count <= 64 else {
            throw PlatformError.responseTooLarge
        }
        // 取消和出队只能有一方取走待执行项。运行中的同步计算结束后再检查调用方取消。
        let pending = OSAllocatedUnfairLock<(PlatformBridgeInvocation, Completion)?>(initialState: nil)
        @Sendable func take() -> (PlatformBridgeInvocation, Completion)? {
            pending.withLock { slot in
                defer { slot = nil }
                return slot
            }
        }
        let result: Result<Data, any Error> = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let accepted = pending.withLock { slot in
                    guard !Task.isCancelled else { return false }
                    slot = (invocation, continuation)
                    return true
                }
                guard accepted else { return continuation.resume(returning: .failure(CancellationError())) }
                queue.async { [byteLimit] in
                    guard let (work, callback) = take() else { return }
                    callback.resume(returning: Result {
                        try autoreleasepool { try Self.evaluate(work, limit: byteLimit) }
                    })
                }
                didEnqueue?()
            }
        } onCancel: {
            take()?.1.resume(returning: .failure(CancellationError()))
        }
        try Task.checkCancellation()
        return try result.get()
    }

    static func makeContext() throws -> JSContext {
        guard let context = JSContext() else { throw PlatformError.bridgeFailed("无法创建平台上下文") }
        let isolated = context.evaluateScript("""
            Object.defineProperty(globalThis, 'WebAssembly', {
              value: undefined, writable: false, configurable: false
            })
            typeof lx === 'undefined' && typeof WebAssembly === 'undefined' &&
              typeof fetch === 'undefined' && typeof XMLHttpRequest === 'undefined' &&
              typeof require === 'undefined' && typeof process === 'undefined'
            """)
        guard context.exception == nil, isolated?.toBool() == true else {
            throw PlatformError.bridgeFailed("平台上下文隔离检查失败")
        }
        return context
    }

    public static func evaluate(_ invocation: PlatformBridgeInvocation, limit: Int = 1024 * 1024) throws -> Data {
        guard invocation.payload.count <= limit, invocation.operation.utf8.count <= 64 else {
            throw PlatformError.responseTooLarge
        }
        guard let json = String(data: invocation.payload, encoding: .utf8) else {
            throw PlatformError.invalidResponse("桥接输入不是 UTF-8")
        }
        let context = try makeContext()
        defer { context.exception = nil }
        let source = PlatformScripts.source(for: invocation.platform)
        guard let run = context.evaluateScript(source), context.exception == nil, run.isObject else {
            throw PlatformError.bridgeFailed("内嵌平台脚本加载失败")
        }
        var failure: PlatformError?
        let primitive: @convention(block) (String, String, String, String) -> String? = { operation, data, key, iv in
            failure = nil
            do { return try PlatformPrimitives.call(operation, data, key, iv) }
            catch {
                failure = error as? PlatformError ?? .bridgeFailed("宿主操作失败")
                return nil
            }
        }
        let result = run.call(withArguments: [primitive, invocation.operation, json])
        if let exception = context.exception {
            let message = exception.forProperty("message")?.toString() ?? ""
            // 可选歌词已在 JS 中单独恢复的解压错误，不得覆盖主词或下一份译文。
            if message == "无效的宿主输入", let failure { throw failure }
            if message.hasPrefix("缺少字段 ") { throw PlatformError.missingField(String(message.dropFirst(5))) }
            if message == "未知平台操作" { throw PlatformError.bridgeFailed(message) }
            throw PlatformError.invalidResponse(message.hasPrefix("无效") ? message : "平台数据解析失败")
        }
        guard let result, result.isString, let output = result.toString() else {
            throw PlatformError.bridgeFailed("平台操作没有返回 JSON")
        }
        guard output.utf8.count <= limit else { throw PlatformError.responseTooLarge }
        return Data(output.utf8)
    }
}

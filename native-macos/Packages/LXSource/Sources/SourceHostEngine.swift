import Foundation
import JavaScriptCore

/// 仅在服务的串行执行队列及包测试中创建。每次加载都换用新的 VM。
final class SourceHostEngine {
    private var context: JSContext?
    private var generation: UInt64?
    private var requestIDs = Set<String>()

    func perform(_ command: HostCommand) -> HostResult {
        do throws(SourceHostError) {
            try command.validate()
            switch command {
            case .checkSandbox:
                return .failure(.invalidRequest) // 仅 XPC 入口处理。
            case .ping:
                guard let start = try? processStartTime(getpid()) else { throw SourceHostError.hostUnavailable }
                return .pid(getpid(), startTime: start)
            case .loadScript(let next, _, let source):
                guard generation.map({ next > $0 }) ?? true else { throw SourceHostError.superseded }
                requestIDs.removeAll()
                context = nil
                generation = next
                guard let fresh = JSContext() else { throw SourceHostError.hostUnavailable }
                _ = try run(source, in: fresh)
                context = fresh
                return .done
            case .unloadScript(let current):
                guard generation == current else { throw SourceHostError.superseded }
                requestIDs.removeAll()
                context = nil
                return .done
            case .evaluate(let current, let id, let text, _):
                guard generation == current, let context else { throw SourceHostError.superseded }
                guard requestIDs.insert(id).inserted else { throw SourceHostError.duplicateRequest }
                let result = try run(text, in: context)
                return .json(try serialize(result, in: context))
            }
        } catch {
            return .failure(error)
        }
    }

    private func run(_ text: String, in context: JSContext) throws(SourceHostError) -> JSValue {
        let script = JSStringCreateWithCFString(text as CFString)
        defer { JSStringRelease(script) }
        guard JSCheckScriptSyntax(context.jsGlobalContextRef, script, nil, 1, nil) else { throw .syntaxError }
        // 只取异常标志，不读取异常内容。
        var exception: JSValueRef?
        guard let result = JSEvaluateScript(context.jsGlobalContextRef, script, nil, nil, 1, &exception),
              exception == nil, let value = JSValue(jsValueRef: result, in: context)
        else { throw .scriptException }
        return value
    }

    private func serialize(_ value: JSValue, in context: JSContext) throws(SourceHostError) -> Data {
        guard !value.isUndefined, !value.isNumber || value.toDouble().isFinite else { throw .invalidResponse }
        var exception: JSValueRef?
        guard let json = JSValueCreateJSONString(context.jsGlobalContextRef, value.jsValueRef, 0, &exception)
        else { throw .invalidResponse }
        defer { JSStringRelease(json) }
        guard JSStringGetLength(json) <= HostCommand.resultLimit else { throw .responseTooLarge }
        let text = JSStringCopyCFString(nil, json) as String
        guard text.utf8.count <= HostCommand.resultLimit else { throw .responseTooLarge }
        return Data(text.utf8)
    }
}

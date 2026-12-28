import Foundation
import JavaScriptCore

final class Route {
    private var run: JSValue?
    var childPID: Int32? { nil }

    func start() throws {
        guard CommandLine.arguments.count == 4 else { throw Failure("缺少 JS 文件路径") }
        guard let context = JSContext() else { throw Failure("无法创建 JavaScriptCore 上下文") }
        let source = try String(contentsOfFile: CommandLine.arguments[3], encoding: .utf8)
        let factory = context.evaluateScript(source)
        if let error = context.exception { throw Failure("解析 JS 失败，\(error)") }
        let digest: @convention(block) (String) -> String = { sha1($0).hex }
        let encode: @convention(block) ([UInt8], String) -> String? = { bytes, format in
            switch format {
            case "base64": return Data(bytes).base64EncodedString()
            case "utf8": return String(bytes: bytes, encoding: .utf8)
            default: return nil
            }
        }
        let decompress: @convention(block) ([UInt8]) -> [UInt8]? = { bytes in
            // JS 侧把 nil 转换为拒绝，沿用 decodeQrc 的失败路径。
            try? unpackBytes(Data(bytes))
        }
        run = factory?.call(withArguments: [digest, encode, decompress])
        if let error = context.exception { throw Failure("加载 JS 失败，\(error)") }
        guard run?.isObject == true else { throw Failure("缺少 JS 入口") }
    }

    func call(_ input: String) throws -> String {
        guard let run else { throw Failure("上下文未启动") }
        var result: String?
        var message = ""
        let finish: @convention(block) (String, String) -> Void = { result = $0; message = $1 }
        run.call(withArguments: [input, finish])
        if let error = run.context.exception { throw Failure("JS 执行失败，\(error)") }
        // 纯计算和同步原生桥产生的微任务应在退出 JS 时全部完成。
        guard let result, !result.isEmpty else {
            throw Failure(message.isEmpty ? "JS 任务未完成" : message)
        }
        return result
    }

    func close() throws { run = nil }
}

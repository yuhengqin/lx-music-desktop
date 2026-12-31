import Foundation
import Testing
@testable import LXSource
@testable import LXSourceHostRuntime

private extension SourceHostEngine {
    func run(_ text: String, generation: UInt64 = 1) -> HostResult {
        perform(.evaluate(generation: generation, requestId: UUID().uuidString, expressionOrAction: text, timeout: 500))
    }
}

@Test("同标识重载创建新 VM，旧代次不能执行、卸载或覆盖")
func generations() throws {
    let engine = SourceHostEngine()
    let start = try #require(try processStartTime(getpid()))
    #expect(engine.perform(.ping) == .pid(getpid(), startTime: start))
    #expect(engine.run("1") == .failure(.superseded))
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "let n = 40")) == .done)
    #expect(engine.run("({answer: n + 2})") == .json(Data(#"{"answer":42}"#.utf8)))
    #expect(engine.run("++n") == .json(Data("41".utf8)))
    #expect(engine.run("null") == .json(Data("null".utf8)))
    #expect(engine.perform(.loadScript(generation: 2, scriptId: "a", source: "void 0")) == .done)
    #expect(engine.run("n") == .failure(.superseded))
    #expect(engine.perform(.unloadScript(generation: 1)) == .failure(.superseded))
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "1")) == .failure(.superseded))
    #expect(engine.run("typeof n", generation: 2) == .json(Data(#""undefined""#.utf8)))
    #expect(engine.perform(.unloadScript(generation: 2)) == .done)
    #expect(engine.run("1", generation: 2) == .failure(.superseded))
}

@Test("加载失败不保留部分初始化，语法和运行错误可区分，异常内容不跨进程返回")
func exceptions() {
    let engine = SourceHostEngine()
    #expect(engine.perform(.loadScript(generation: 0, scriptId: "a", source: "const =")) == .failure(.syntaxError))
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "let n=0; throw 1")) == .failure(.scriptException))
    #expect(engine.run("n") == .failure(.superseded))
    #expect(engine.perform(.loadScript(generation: 2, scriptId: "a", source: "let n=1")) == .done)
    #expect(engine.run("(", generation: 2) == .failure(.syntaxError))
    #expect(engine.run("throw {toString(){throw 5}}", generation: 2) == .failure(.scriptException))
    #expect(engine.run("throw new SyntaxError()", generation: 2) == .failure(.scriptException))
    for text in ["undefined", "NaN", "1n", "const obj = {}; obj.x = obj; obj", "({get x(){throw 1}})"] {
        #expect(engine.run(text, generation: 2) == .failure(.invalidResponse))
    }
    #expect(engine.run("n", generation: 2) == .json(Data("1".utf8)))
}

@Test("无原生、网络、文件、环境、凭据和曲库入口")
func isolation() throws {
    let engine = SourceHostEngine()
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data("probe".utf8).write(to: file, options: .withoutOverwriting)
    defer { try? FileManager.default.removeItem(at: file) }
    let path = String(decoding: try JSONEncoder().encode(file.path), as: UTF8.self)
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "probe", source: "void 0")) == .done)
    #expect(engine.run("typeof setTimeout === 'function'") == .json(Data("true".utf8)))
    for name in ["require", "process", "Buffer", "window", "document", "fetch", "XMLHttpRequest",
                 "WebSocket", "FileManager", "URLSession", "ObjC", "NSFileManager", "NSProcessInfo",
                 "SecItemCopyMatching", "LXLibrary", "accountScope", "utility"] {
        #expect(engine.run("typeof \(name) === 'undefined'") == .json(Data("true".utf8)))
    }
    engine.check("return Object.keys(lx).join() === 'utils' && typeof lx.request === 'undefined'")
    for text in ["require('fs').readFileSync(\(path))", "FileManager.default.contents(\(path))",
                 "process.env.LX_SOURCE_PROBE", "ObjC.import('Foundation')", "SecItemCopyMatching({})",
                 "document.createElement('a')", "new XMLHttpRequest()", "Function('return process')()"] {
        #expect(engine.run(text) == .failure(.scriptException))
    }
}

@Test("脚本、表达式与 JSON 按 UTF-8 限额，拒绝篡改 JSON.stringify 伪造返回")
func limits() {
    let engine = SourceHostEngine()
    let huge = String(repeating: "x", count: HostCommand.scriptLimit + 1)
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: huge)) == .failure(.scriptTooLarge))
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "JSON.stringify=()=> '0'")) == .done)
    #expect(engine.run(huge) == .failure(.expressionTooLarge))
    #expect(engine.run("'x'.repeat(1048575)") == .failure(.responseTooLarge))
    #expect(engine.run("'乐'.repeat(350000)") == .failure(.responseTooLarge))
    #expect(engine.run("42") == .json(Data("42".utf8)))
}

@Test("同代次已执行的请求不得再次执行")
func repeatedID() {
    let engine = SourceHostEngine()
    let request = HostCommand.evaluate(generation: 1, requestId: "same", expressionOrAction: "++n", timeout: 500)
    #expect(engine.perform(.loadScript(generation: 1, scriptId: "a", source: "let n=0")) == .done)
    #expect(engine.perform(request) == .json(Data("1".utf8)))
    #expect(engine.perform(request) == .failure(.duplicateRequest))
    #expect(engine.run("n") == .json(Data("1".utf8)))
}

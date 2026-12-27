import Foundation
import Security

private func hasSandbox() -> Bool {
    var code: SecCode?
    var signedCode: SecStaticCode?
    var info: CFDictionary?
    let flags = SecCSFlags()
    guard SecCodeCopySelf(flags, &code) == errSecSuccess, let code,
          SecCodeCheckValidity(code, flags, nil) == errSecSuccess,
          SecCodeCopyStaticCode(code, flags, &signedCode) == errSecSuccess, let signedCode,
          SecCodeCopySigningInformation(signedCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
          let signing = info as? [String: Any],
          let entitlements = signing[kSecCodeInfoEntitlementsDict as String] as? [String: Any],
          let enabled = entitlements["com.apple.security.app-sandbox"] as? NSNumber,
          CFGetTypeID(enabled) == CFBooleanGetTypeID(), enabled.boolValue else { return false }
    return LXSourceSandboxDeniesLookup() == 1
}

private final class Service: NSObject, SourceHostProtocol {
    // NSXPCConnection 在各自的串行消息队列上同步调用，每条连接独占一个引擎。
    private let engine = SourceHostEngine()
    private static let sandboxed = hasSandbox()
    private static let instanceId = UUID().uuidString
    private var binding = HostBinding(instanceId: Service.instanceId)

    func execute(_ request: HostRequest) -> HostReply {
        guard Self.sandboxed else {
            return HostReply(generation: request.command.generation, requestId: request.command.requestId,
                             instanceId: Self.instanceId, result: .failure(.sandboxRequired))
        }
        return binding.respond(to: request, execute: run)
    }

    private func run(_ command: HostCommand) -> HostResult {
        if case .checkSandbox(let id) = command {
            // 路径只能指向自检专用文件，不接受任意路径，也不返回文件内容。
            let fd = open("/private/tmp/LXSourceProbe-\(id.uuidString)", O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
            if fd >= 0 {
                close(fd)
                return .failure(.sandboxRequired)
            }
            let code = errno
            return code == EPERM || code == EACCES ? .accessDenied(code) : .failure(.invalidResponse)
        }
        // 客户端本身退出时，避免遗留无限运行的 JS。正常超时由客户端先裁决。
        let limit: Int
        if case .evaluate(_, _, _, let timeout) = command, (1...HostCommand.defaultTimeout).contains(timeout) {
            limit = timeout
        } else {
            limit = HostCommand.defaultTimeout
        }
        let watchdog = DispatchWorkItem { _exit(EXIT_FAILURE) }
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(limit + 1000), execute: watchdog)
        defer { watchdog.cancel() }
        return autoreleasepool { engine.perform(command) }
    }

    func perform(_ message: Data, withReply reply: @escaping @Sendable (Data) -> Void) {
        let result: HostReply
        if message.count <= HostCommand.wireLimit,
           let request = try? PropertyListDecoder().decode(HostRequest.self, from: message) {
            result = execute(request)
        } else {
            result = HostReply(generation: nil, requestId: nil, instanceId: Self.instanceId, result: .failure(.invalidRequest))
        }
        do {
            reply(try PropertyListEncoder().encode(result))
        } catch {
            reply(Data()) // 客户端将不可解码的信封判为 invalidResponse。
        }
    }
}

private final class ListenerDelegate: NSObject, NSXPCListenerDelegate {
    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: SourceHostProtocol.self)
        connection.exportedObject = Service()
        connection.resume()
        return true
    }
}

if CommandLine.arguments.contains("--check-sandbox-refusal") {
    let service = Service()
    let load = HostCommand.loadScript(generation: 1, scriptId: "test", source: "1")
    let evaluate = HostCommand.evaluate(generation: 1, requestId: "test", expressionOrAction: "1", timeout: 300)
    for command in [HostCommand.ping, load, evaluate] {
        let request = HostRequest(command: command, expectedInstanceId: nil)
        guard service.execute(request).result == .failure(.sandboxRequired) else { exit(EXIT_FAILURE) }
    }
    print("缺失 App Sandbox 时加载和求值均被拒绝，sandboxRequired")
    exit(EXIT_SUCCESS)
}

private let delegate = ListenerDelegate()
let listener = NSXPCListener.service()
listener.delegate = delegate
listener.resume()

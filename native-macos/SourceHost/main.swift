import Foundation
import LXNetwork
import Security
import XPC
import os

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
    // 每个连接在串行消息队列上完成握手和准入，求值由各 VM 异步执行。
    private let engine: SourceHostEngine

    init(connection: NSXPCConnection? = nil) {
        engine = SourceHostEngine { [weak connection] generation, requestId in
            RemoteHTTPExecutor(connection, instanceId: Service.instanceId, generation: generation, requestId: requestId)
        }
    }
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
        if case .ping = command {
            guard let start = try? processStartTime(getpid()) else { return .failure(.hostUnavailable) }
            return .pid(getpid(), startTime: start)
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
            if (request.mode != .regular || request.command.requestId != nil), Self.sandboxed {
                let command = request.command
                let admission = binding.respond(to: request) { _ in
                    guard case .evaluate = command else { return .failure(.invalidRequest) }
                    do throws(SourceHostError) { try command.validate() } catch { return .failure(error) }
                    return .done
                }
                if admission.result == .done, case .evaluate(let generation, let id, _, let timeout) = command {
                    if request.mode == .cancel {
                        // 不在 XPC 消息队列上等待退役，线程退出并归还并发名额才确认。
                        engine.cancelIsolated(generation: generation, requestId: id) {
                            reply((try? PropertyListEncoder().encode(admission)) ?? Data())
                        }
                        return
                    }
                    let respond: @Sendable (HostResult) -> Void = { outcome in
                        let response = HostReply(generation: generation, requestId: id,
                            instanceId: Service.instanceId, result: outcome)
                        reply((try? PropertyListEncoder().encode(response)) ?? Data())
                    }
                    // 覆盖排队、重放与初始求值，不能在 XPC 入口返回时提前解除。
                    let watchdog = DispatchWorkItem { _exit(EXIT_FAILURE) }
                    DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(timeout + 1000), execute: watchdog)
                    let initial = request.mode == .isolated
                        ? engine.startIsolated(command, completion: respond)
                        : engine.enqueueShared(command, completion: respond)
                    if let initial {
                        initial.notify(queue: .global(), work: DispatchWorkItem { watchdog.cancel() })
                    } else {
                        watchdog.cancel()
                    }
                    return
                }
                result = admission
            } else {
                result = execute(request)
            }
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

// 两次请求之间可能整曲都没有消息，事务与连接同寿命。
private final class ConnectionTransaction: Sendable {
    private let active = OSAllocatedUnfairLock(initialState: true)

    init() { xpc_transaction_begin() }

    func end() {
        active.withLock { active in
            guard active else { return }
            active = false
            xpc_transaction_end()
        }
    }

    deinit { end() }
}

private final class ListenerDelegate: NSObject, NSXPCListenerDelegate {
    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection connection: NSXPCConnection) -> Bool {
        connection.exportedInterface = NSXPCInterface(with: SourceHostProtocol.self)
        connection.remoteObjectInterface = NSXPCInterface(with: SourceHTTPProtocol.self)
        connection.exportedObject = Service(connection: connection)
        let transaction = ConnectionTransaction()
        connection.invalidationHandler = { [weak connection] in
            connection?.exportedObject = nil
            transaction.end()
        }
        connection.resume()
        return true
    }
}

if CommandLine.arguments.contains("--check-sandbox-refusal") {
    let service = Service()
    let load = HostCommand.loadScript(generation: 1, scriptId: "test", source: "1")
    let evaluate = HostCommand.evaluate(generation: 1, requestId: "test", expressionOrAction: "1", timeout: 300)
    for command in [
        HostCommand.ping, load, evaluate, .platformSDK(inputJSON: "[]"),
        .platformBridge(.init(platform: .tx, operation: "zzcSign", payload: Data("{}".utf8)))
    ] {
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

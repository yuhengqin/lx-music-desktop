import Foundation
import os
#if !LX_PIPE_TEST
import LXNetwork
#endif

public enum SourceHostError: String, Error, Codable, Sendable {
    case syntaxError, scriptException, invalidResponse
    case invalidRequest, duplicateRequest, scriptTooLarge, expressionTooLarge, responseTooLarge
    case superseded, cancelled, timeout, hostUnavailable, instanceMismatch, sandboxRequired, terminationFailed
}

// 每代托管请求由会话按入队顺序编号。取消和超时可能跳号，水位以下一律拒绝。
// 外部任意 ID 不能安全淘汰，达到上限后拒收新 ID，直到换代。
package struct HostRequestIDs {
    package init() {}
    static let opaqueLimit = 1024
    private var highWater: UInt64 = 0
    private var opaque = Set<String>()
    package var retainedCount: Int { opaque.count + (highWater == 0 ? 0 : 1) }

    func next() throws(SourceHostError) -> String {
        guard highWater < UInt64.max else { throw .invalidRequest }
        return "lx:\(highWater + 1)"
    }

    package mutating func admit(_ id: String) throws(SourceHostError) {
        if id.hasPrefix("lx:"), let number = UInt64(id.dropFirst(3)), number > 0, id == "lx:\(number)" {
            guard number > highWater else { throw .duplicateRequest }
            highWater = number
        } else {
            guard !opaque.contains(id) else { throw .duplicateRequest }
            guard opaque.count < Self.opaqueLimit else { throw .invalidRequest }
            opaque.insert(id)
        }
    }
}

// 只有托管音源携带这五项，原文另传，来源、账号及请求身份不进入脚本。
package struct HostScriptInfo: Codable, Sendable, Equatable {
    package let name: String
    package let description: String
    package let version: String
    package let author: String
    package let homepage: String
}

package enum HostCommand: Codable, Sendable, Equatable {
    case ping
    case checkSandbox(UUID)
    case checkSyntax(String)
    case platformSDK(inputJSON: String)
    #if !LX_PIPE_TEST
    case platformBridge(PlatformBridgeInvocation)
    #endif
    case loadScript(generation: UInt64, scriptId: String, source: String, info: HostScriptInfo? = nil)
    case unloadScript(generation: UInt64)
    case evaluate(generation: UInt64, requestId: String, expressionOrAction: String, timeout: Int)

    package static let platformLimit = 16 * 1024
    package static let platformBridgeLimit = 1024 * 1024
    package static let defaultTimeout = 20_000
    static let scriptLimit = 2 * 1024 * 1024
    static let expressionLimit = 256 * 1024
    package static let resultLimit = 1024 * 1024
    // 二进制 plist 的非 ASCII 字符串可能使用 UTF-16。
    static let wireLimit = 2 * scriptLimit + 4096

    var generation: UInt64? {
        switch self {
        case .loadScript(let value, _, _, _), .unloadScript(let value), .evaluate(let value, _, _, _): value
        case .ping, .checkSandbox, .checkSyntax, .platformSDK: nil
        #if !LX_PIPE_TEST
        case .platformBridge: nil
        #endif
        }
    }

    var requestId: String? {
        if case .evaluate(_, let id, _, _) = self { return id }
        return nil
    }

    package func validate() throws(SourceHostError) {
        switch self {
        case .loadScript(_, let id, let text, let info):
            if let info {
                guard info.name.utf16.count <= 128, info.description.utf16.count <= 39,
                      info.version.utf16.count <= 39, info.author.utf16.count <= 59,
                      info.homepage.utf16.count <= 1027 else { throw .invalidRequest }
            }
            guard (1...256).contains(id.utf8.count) else { throw .invalidRequest }
            fallthrough
        case .checkSyntax(let text):
            guard !text.isEmpty else { throw .invalidRequest }
            guard text.utf8.count <= Self.scriptLimit else { throw .scriptTooLarge }
        case .evaluate(_, let id, let text, let timeout):
            guard (1...256).contains(id.utf8.count), !text.isEmpty, (1...Self.defaultTimeout).contains(timeout)
            else { throw .invalidRequest }
            guard text.utf8.count <= Self.expressionLimit else { throw .expressionTooLarge }
        case .platformSDK(let input):
            guard !input.isEmpty else { throw .invalidRequest }
            guard input.utf8.count <= Self.platformLimit else { throw .expressionTooLarge }
        #if !LX_PIPE_TEST
        case .platformBridge(let invocation):
            guard (1...64).contains(invocation.operation.utf8.count), !invocation.payload.isEmpty else {
                throw .invalidRequest
            }
            guard invocation.payload.count <= Self.platformBridgeLimit else { throw .expressionTooLarge }
        #endif
        case .ping, .checkSandbox, .unloadScript: break
        }
    }
}

struct HostRequest: Codable, Sendable {
    let command: HostCommand
    let expectedInstanceId: String?
    enum Mode: Codable, Sendable { case regular, isolated, cancel }
    var mode: Mode = .regular
}

package enum HostResult: Codable, Sendable, Equatable {
    case pid(Int32, startTime: UInt64)
    case done
    case accessDenied(Int32)
    case json(Data)
    case failure(SourceHostError)
    #if !LX_PIPE_TEST
    case platformFailure(PlatformError)
    #endif
}

struct HostReply: Codable, Sendable {
    let generation: UInt64?
    let requestId: String?
    let instanceId: String
    let result: HostResult
}

// 每条连接独立握手。即使 XPC 在另一个进程上自动重建连接，旧命令也不能进入引擎。
struct HostBinding {
    let instanceId: String
    private var handshaken = false

    init(instanceId: String) {
        self.instanceId = instanceId
    }

    mutating func respond(to request: HostRequest, execute: (HostCommand) -> HostResult) -> HostReply {
        let command = request.command
        let result: HostResult
        if !handshaken, command == .ping, request.expectedInstanceId == nil {
            result = execute(command)
            if case .pid = result { handshaken = true }
        } else if handshaken, request.expectedInstanceId == instanceId {
            result = execute(command)
        } else {
            result = .failure(.instanceMismatch)
        }
        return HostReply(generation: command.generation, requestId: command.requestId,
                         instanceId: instanceId, result: result)
    }
}

// 两个目标共用固定的 ObjC 名称。只传值类型信封，不允许传递远程对象。
@objc(LXSourceHostProtocol)
protocol SourceHostProtocol {
    func perform(_ message: Data, withReply reply: @escaping @Sendable (Data) -> Void)
}

// 两端分别读取内核记录的启动时间（微秒），可识别握手回调送达前 PID 已复用的情况。
package func processStartTime(_ pid: Int32) throws -> UInt64? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    let count = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size)
    if count == 0 {
        let code = errno
        if code == ESRCH { return nil }
        throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
    }
    guard count == size, info.pbi_pid == pid, info.pbi_start_tvsec > 0 else {
        throw SourceHostError.invalidResponse
    }
    return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
}

// 同一会话重连时复用，候选会话独立。已撤销代次不能覆盖新代的记录。
package final class UpdateAlertClaims: Sendable {
    package init() {}
    private let last = OSAllocatedUnfairLock<UInt64?>(initialState: nil)

    package func claim(_ generation: UInt64) -> Bool {
        last.withLock { value in
            if let value, value >= generation { return false }
            value = generation
            return true
        }
    }
}

// 反向接口只接收值类型请求和归属标识，不传网络句柄或代理设置。
@objc(LXSourceHTTPProtocol)
protocol SourceHTTPProtocol {
    func transfer(_ message: Data, identity: Data, withReply reply: @escaping @Sendable (Data) -> Void)
    func cancelTransfer(_ message: Data)
    func claimAlert(_ identity: Data, withReply reply: @escaping @Sendable (Bool) -> Void)
}

struct HTTPIdentity: Codable, Hashable, Sendable {
    let instanceId: String
    let generation: UInt64
    let requestId: String?
    let transferId: UUID
}

// 身份单独编码，主进程只需解码小信封就能核对归属并预留正文预算。
package enum HTTPMessage {
    static let identityLimit = 2048
    package static let ownerLimit = 16
    static let connectionLimit = 64
    static let byteLimit = 32 * 1024 * 1024
    static let wireLimit = ScriptHTTPRequest.bodyLimit + 256 * 1024
}

enum HTTPReply: Codable, Sendable {
    case response(ScriptHTTPResponse)
    case failure(ScriptHTTPError)

    func encoded() -> Data {
        // 空信封由对端判为传输失败。
        (try? PropertyListEncoder().encode(self)) ?? Data()
    }
}

// 仅服务端使用。连接由 XPC 管理，弱引用避免服务、连接和引擎互相持有。
package final class RemoteHTTPExecutor: ScriptRequestExecutor, @unchecked Sendable {
    private weak var connection: NSXPCConnection?
    private let instanceId: String
    private let generation: UInt64
    private let requestId: String?

    init(_ connection: NSXPCConnection?, instanceId: String, generation: UInt64, requestId: String?) {
        self.connection = connection
        self.instanceId = instanceId
        self.generation = generation
        self.requestId = requestId
    }

    // 仅在首次发送时由独立脚本线程调用。主进程只核对在途请求并原子占位，不等待 JS 或网络。
    package func claimAlert() -> Bool {
        let identity = HTTPIdentity(instanceId: instanceId, generation: generation, requestId: requestId, transferId: UUID())
        guard let key = try? PropertyListEncoder().encode(identity),
              let peer = connection?.synchronousRemoteObjectProxyWithErrorHandler({ _ in }) as? any SourceHTTPProtocol
        else { return false }
        let result = OSAllocatedUnfairLock(initialState: false)
        peer.claimAlert(key) { allowed in result.withLock { $0 = allowed } }
        return result.withLock { $0 }
    }

    package func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        let identity = HTTPIdentity(instanceId: instanceId, generation: generation, requestId: requestId, transferId: UUID())
        guard let data = try? PropertyListEncoder().encode(request), data.count <= HTTPMessage.wireLimit,
              let cancel = try? PropertyListEncoder().encode(identity), cancel.count <= HTTPMessage.identityLimit,
              let peer = connection?.remoteObjectProxyWithErrorHandler({ _ in completion(.failure(.network)) })
                as? any SourceHTTPProtocol else {
            completion(.failure(.network))
            return {}
        }
        peer.transfer(data, identity: cancel) { reply in
            guard reply.count <= RequestGuard.maxResponseBytes + 256 * 1024,
                  let result = try? PropertyListDecoder().decode(HTTPReply.self, from: reply)
            else { return completion(.failure(.network)) }
            switch result {
            case .response(let response): completion(.success(response))
            case .failure(let error): completion(.failure(error))
            }
        }
        return { [self] in
            let proxy = connection?.remoteObjectProxyWithErrorHandler { _ in completion(.failure(.network)) }
            (proxy as? any SourceHTTPProtocol)?.cancelTransfer(cancel)
        }
    }
}

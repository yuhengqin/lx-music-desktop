import Foundation

public enum SourceHostError: String, Error, Codable, Sendable {
    case syntaxError, scriptException, invalidResponse
    case invalidRequest, duplicateRequest, scriptTooLarge, expressionTooLarge, responseTooLarge
    case superseded, cancelled, timeout, hostUnavailable, instanceMismatch, sandboxRequired, terminationFailed
}

enum HostCommand: Codable, Sendable, Equatable {
    case ping
    case checkSandbox(UUID)
    case loadScript(generation: UInt64, scriptId: String, source: String)
    case unloadScript(generation: UInt64)
    case evaluate(generation: UInt64, requestId: String, expressionOrAction: String, timeout: Int)

    static let defaultTimeout = 20_000
    static let scriptLimit = 2 * 1024 * 1024
    static let expressionLimit = 256 * 1024
    static let resultLimit = 1024 * 1024
    // 二进制 plist 的非 ASCII 字符串可能使用 UTF-16。
    static let wireLimit = 2 * scriptLimit + 4096

    var generation: UInt64? {
        switch self {
        case .loadScript(let value, _, _), .unloadScript(let value), .evaluate(let value, _, _, _): value
        case .ping, .checkSandbox: nil
        }
    }

    var requestId: String? {
        if case .evaluate(_, let id, _, _) = self { return id }
        return nil
    }

    func validate() throws(SourceHostError) {
        switch self {
        case .loadScript(_, let id, let text):
            guard (1...256).contains(id.utf8.count), !text.isEmpty else { throw .invalidRequest }
            guard text.utf8.count <= Self.scriptLimit else { throw .scriptTooLarge }
        case .evaluate(_, let id, let text, let timeout):
            guard (1...256).contains(id.utf8.count), !text.isEmpty, (1...Self.defaultTimeout).contains(timeout)
            else { throw .invalidRequest }
            guard text.utf8.count <= Self.expressionLimit else { throw .expressionTooLarge }
        case .ping, .checkSandbox, .unloadScript: break
        }
    }
}

struct HostRequest: Codable, Sendable {
    let command: HostCommand
    let expectedInstanceId: String?
}

enum HostResult: Codable, Sendable, Equatable {
    case pid(Int32, startTime: UInt64)
    case done
    case accessDenied(Int32)
    case json(Data)
    case failure(SourceHostError)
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
func processStartTime(_ pid: Int32) throws -> UInt64? {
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

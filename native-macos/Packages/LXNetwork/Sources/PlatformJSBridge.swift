import Foundation

/// 宿主只接收协议操作和 UTF-8 JSON，不接收任意脚本或请求执行器。
public struct PlatformBridgeInvocation: Codable, Sendable, Equatable {
    public let platform: PlatformID
    public let operation: String
    public let payload: Data

    public init(platform: PlatformID, operation: String, payload: Data) {
        self.platform = platform
        self.operation = operation
        self.payload = payload
    }
}

public protocol PlatformJSBridge: Sendable {
    func invoke(_ invocation: PlatformBridgeInvocation) async throws -> Data
}

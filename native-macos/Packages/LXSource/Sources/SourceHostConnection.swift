import Foundation

typealias HostCallback = @Sendable (Result<HostReply, SourceHostError>) -> Void
typealias DisconnectHandler = @Sendable () -> Void

typealias HostCleanup = @Sendable () async throws -> Void

protocol HostConnection: AnyObject {
    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess
    func send(_ request: HostRequest, reply: @escaping HostCallback)
    func invalidate() -> HostCleanup?
}

final class SourceHostConnection: HostConnection {
    private let connection = NSXPCConnection(serviceName: "com.lxmusic.native.validation.source-host")

    private var peer: HostProcess?

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        let remote = connection.processIdentifier
        guard pid == remote, let current = try HostProcess.lookup(remote),
              current.startTime == startTime, peer == nil || peer == current else { throw SourceHostError.hostUnavailable }
        peer = current
        return current
    }

    init(onDisconnect: @escaping DisconnectHandler) {
        connection.remoteObjectInterface = NSXPCInterface(with: SourceHostProtocol.self)
        connection.interruptionHandler = onDisconnect
        connection.invalidationHandler = onDisconnect
        connection.resume()
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        let proxy = connection.remoteObjectProxyWithErrorHandler { error in
            if CommandLine.arguments.contains("--source-host-check") {
                let diagnostic = error as NSError
                let message = diagnostic.userInfo[NSDebugDescriptionErrorKey] as? String ?? diagnostic.localizedDescription
                FileHandle.standardError.write(Data("XPC \(diagnostic.domain) \(diagnostic.code) \(message)\n".utf8))
            }
            reply(.failure(.hostUnavailable))
        }
        guard let host = proxy as? any SourceHostProtocol else {
            reply(.failure(.hostUnavailable))
            return
        }
        do {
            let message = try PropertyListEncoder().encode(request)
            host.perform(message) { data in
                guard data.count <= HostCommand.resultLimit + 4096,
                      let result = try? PropertyListDecoder().decode(HostReply.self, from: data)
                else { return reply(.failure(.invalidResponse)) }
                reply(.success(result))
            }
        } catch {
            reply(.failure(.invalidRequest))
        }
    }

    func invalidate() -> HostCleanup? {
        connection.invalidate()
        guard let peer else { return nil } // 尚在首次握手，未派发脚本。
        return { try await peer.terminate() }
    }
}

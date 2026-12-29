import Foundation
import LXNetwork
import os

typealias HostCallback = @Sendable (Result<HostReply, SourceHostError>) -> Void
typealias DisconnectHandler = @Sendable () -> Void

typealias HostCleanup = @Sendable () async throws -> Void

protocol HostConnection: AnyObject {
    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess
    func send(_ request: HostRequest, reply: @escaping HostCallback)
    func revokeHTTP()
    func invalidate() -> HostCleanup?
}

// Application 服务可能为多条连接复用同一进程。只有故障终止才通知同一启动身份下
// 的所有连接撤权并共用退出结果，常规卸载不接触进程及其他连接。
final class HostPeers: Sendable {
    private struct Group {
        let peer: HostProcess
        var listeners: [UUID: DisconnectHandler] = [:]
        var termination: Task<Void, any Error>?
    }
    private let groups = OSAllocatedUnfairLock(initialState: [Int32: Group]())

    func bind(_ peer: HostProcess, id: UUID, disconnect: @escaping DisconnectHandler) throws {
        try groups.withLock { groups in
            if groups[peer.pid]?.peer != peer { groups[peer.pid] = Group(peer: peer) }
            guard groups[peer.pid]?.termination == nil else { throw SourceHostError.hostUnavailable }
            groups[peer.pid]?.listeners[id] = disconnect
        }
    }

    func remove(_ peer: HostProcess, id: UUID) {
        groups.withLock { groups in
            guard groups[peer.pid]?.peer == peer else { return }
            groups[peer.pid]?.listeners[id] = nil
            if groups[peer.pid]?.listeners.isEmpty == true && groups[peer.pid]?.termination == nil {
                groups[peer.pid] = nil
            }
        }
    }

    func terminate(_ peer: HostProcess, using kill: @escaping HostCleanup) async throws {
        let (task, listeners) = groups.withLock { groups -> (Task<Void, any Error>, [DisconnectHandler]) in
            if groups[peer.pid] == nil { groups[peer.pid] = Group(peer: peer) }
            guard let group = groups[peer.pid], group.peer == peer else { return (Task.detached(operation: kill), []) }
            if let existing = group.termination { return (existing, []) }
            let task = Task.detached(operation: kill)
            groups[peer.pid]?.termination = task
            return (task, Array(group.listeners.values))
        }
        for disconnect in listeners { disconnect() }
        try await task.value
        groups.withLock { groups in
            if groups[peer.pid]?.peer == peer { groups[peer.pid] = nil }
        }
    }
}

final class SourceHostConnection: HostConnection {
    private static let peers = HostPeers()
    private let id = UUID()
    private let disconnect: DisconnectHandler
    private let connection = NSXPCConnection(serviceName: "com.lxmusic.native.validation.source-host")

    private let broker: HTTPBroker
    private var peer: HostProcess?

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        let remote = connection.processIdentifier
        guard pid == remote, let current = try HostProcess.lookup(remote),
              current.startTime == startTime, peer == nil || peer == current else { throw SourceHostError.hostUnavailable }
        try Self.peers.bind(current, id: id, disconnect: disconnect)
        peer = current
        return current
    }

    init(executor: any ScriptRequestExecutor, claims: UpdateAlertClaims, onDisconnect: @escaping DisconnectHandler) {
        broker = HTTPBroker(executor, claims: claims)
        disconnect = { [broker] in
            broker.invalidate()
            onDisconnect()
        }
        connection.exportedInterface = NSXPCInterface(with: SourceHTTPProtocol.self)
        connection.exportedObject = broker
        connection.remoteObjectInterface = NSXPCInterface(with: SourceHostProtocol.self)
        connection.interruptionHandler = disconnect
        connection.invalidationHandler = disconnect
        connection.resume()
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        broker.prepare(request)
        let proxy = connection.remoteObjectProxyWithErrorHandler { [broker] error in
            broker.revoke(request)
            if CommandLine.arguments.contains("--source-host-check") {
                let diagnostic = error as NSError
                let message = diagnostic.userInfo[NSDebugDescriptionErrorKey] as? String ?? diagnostic.localizedDescription
                FileHandle.standardError.write(Data("XPC \(diagnostic.domain) \(diagnostic.code) \(message)\n".utf8))
            }
            reply(.failure(.hostUnavailable))
        }
        guard let host = proxy as? any SourceHostProtocol else {
            broker.revoke(request)
            reply(.failure(.hostUnavailable))
            return
        }
        do {
            let message = try PropertyListEncoder().encode(request)
            host.perform(message) { [broker] data in
                broker.revoke(request)
                guard data.count <= HostCommand.resultLimit + 4096,
                      let result = try? PropertyListDecoder().decode(HostReply.self, from: data)
                else { return reply(.failure(.invalidResponse)) }
                if case .loadScript = request.command, result.result != .done { broker.invalidate() }
                reply(.success(result))
            }
        } catch {
            broker.revoke(request)
            reply(.failure(.invalidRequest))
        }
    }

    deinit {
        if let peer { Self.peers.remove(peer, id: id) }
        connection.invalidate()
    }

    func revokeHTTP() { broker.invalidate() }

    func invalidate() -> HostCleanup? {
        broker.invalidate()
        connection.invalidate()
        guard let peer else { return nil } // 尚在首次握手，未派发脚本。
        return { try await Self.peers.terminate(peer) { try await peer.terminate() } }
    }
}

// 锁仅保护授权和登记表。正文保存在有界表中，队列只投递一个排空任务，
// 避免执行器阻塞时，取消后又入队的请求仍被旧闭包无限持有。
final class HTTPBroker: NSObject, SourceHTTPProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private let queue = DispatchQueue(label: "com.lxmusic.source.http")
    private let executor: any ScriptRequestExecutor
    private var instance: String?
    private var generation: UInt64?
    private var loading = false
    private var owners = Set<String>()
    private var draining = false
    private var nextToken: UInt64 = 0
    private var bytes = 0
    private var active: [HTTPIdentity: Entry] = [:]

    private final class Entry {
        let token: UInt64
        let size: Int
        let reply: @Sendable (Data) -> Void
        var message: Data?
        var cancel: ScriptHTTPCancel?
        var revoked = false

        init(_ token: UInt64, _ message: Data, size: Int, reply: @escaping @Sendable (Data) -> Void) {
            self.token = token
            self.size = size
            self.message = message
            self.reply = reply
        }
    }

    private let claims: UpdateAlertClaims
    init(_ executor: any ScriptRequestExecutor, claims: UpdateAlertClaims = UpdateAlertClaims()) {
        self.executor = executor
        self.claims = claims
    }

    func claimAlert(_ identity: Data, withReply reply: @escaping @Sendable (Bool) -> Void) {
        guard identity.count <= HTTPMessage.identityLimit,
              let key = try? PropertyListDecoder().decode(HTTPIdentity.self, from: identity),
              let id = key.requestId else { return reply(false) }
        let allowed = lock.withLock {
            key.instanceId == instance && key.generation == generation && owners.contains(id) && claims.claim(key.generation)
        }
        reply(allowed)
    }

    var usage: (count: Int, bytes: Int) { lock.withLock { (active.count, bytes) } }

    func prepare(_ request: HostRequest) {
        guard let instance = request.expectedInstanceId else { return }
        let removed: [Entry] = lock.withLock {
            switch request.command {
            case .loadScript(let generation, _, _, _):
                let entries = clear()
                self.instance = instance
                self.generation = generation
                loading = true
                return entries
            case .unloadScript: return clear()
            case .evaluate(let generation, let id, _, _) where generation == self.generation && instance == self.instance:
                if request.mode == .cancel { return removeOwner(id) }
                if request.mode == .isolated && !loading { owners.insert(id) }
            default: break
            }
            return []
        }
        cancel(removed)
    }

    func revoke(_ request: HostRequest) {
        let removed: [Entry] = lock.withLock {
            guard request.expectedInstanceId == instance, request.command.generation == generation else { return [] }
            if case .loadScript = request.command { return removeOwner(nil) }
            if request.mode == .isolated, let id = request.command.requestId { return removeOwner(id) }
            return []
        }
        cancel(removed)
    }

    func invalidate() { cancel(lock.withLock { clear() }) }

    private func clear() -> [Entry] {
        instance = nil
        generation = nil
        loading = false
        owners.removeAll()
        return active.keys.compactMap { remove($0, revoked: true) }
    }

    private func removeOwner(_ id: String?) -> [Entry] {
        if let id { owners.remove(id) } else { loading = false }
        return active.keys.filter { $0.requestId == id }.compactMap { remove($0, revoked: true) }
    }

    // 唯一归还额度的位置。回调和执行器的取消函数均在锁外调用。
    private func remove(_ key: HTTPIdentity, revoked: Bool) -> Entry? {
        guard let entry = active.removeValue(forKey: key) else { return nil }
        bytes -= entry.size
        entry.revoked = revoked
        entry.message = nil
        return entry
    }

    private func cancel(_ entries: [Entry]) {
        for entry in entries {
            entry.cancel?()
            entry.reply(HTTPReply.failure(.cancelled).encoded())
        }
    }

    func cancelTransfer(_ message: Data) {
        guard message.count <= HTTPMessage.identityLimit,
              let key = try? PropertyListDecoder().decode(HTTPIdentity.self, from: message) else { return }
        if let entry = lock.withLock({ remove(key, revoked: true) }) { cancel([entry]) }
    }

    func transfer(_ message: Data, identity: Data, withReply reply: @escaping @Sendable (Data) -> Void) {
        guard identity.count <= HTTPMessage.identityLimit, message.count <= HTTPMessage.wireLimit,
              let key = try? PropertyListDecoder().decode(HTTPIdentity.self, from: identity)
        else { return reply(HTTPReply.failure(.invalidOptions).encoded()) }
        let size = identity.count + message.count
        let error: ScriptHTTPError? = lock.withLock {
            guard key.instanceId == instance, key.generation == generation,
                  key.requestId.map(owners.contains) ?? loading, active[key] == nil else { return .cancelled }
            guard active.count < HTTPMessage.connectionLimit, bytes + size <= HTTPMessage.byteLimit,
                  active.keys.lazy.filter({ $0.requestId == key.requestId }).count < HTTPMessage.ownerLimit
            else { return .overloaded }
            nextToken += 1
            active[key] = Entry(nextToken, message, size: size, reply: reply)
            bytes += size
            if !draining {
                draining = true
                queue.async { self.drain() }
            }
            return nil
        }
        if let error { reply(HTTPReply.failure(error).encoded()) }
    }

    private func next() -> (HTTPIdentity, Entry, Data)? {
        lock.withLock {
            guard let (key, entry) = active.lazy.filter({ $0.value.message != nil })
                .min(by: { $0.value.token < $1.value.token }), let data = entry.message else {
                draining = false
                return nil
            }
            entry.message = nil
            return (key, entry, data)
        }
    }

    private func drain() {
        while let (key, entry, data) = next() {
            autoreleasepool {
                let token = entry.token
                guard let request = try? PropertyListDecoder().decode(ScriptHTTPRequest.self, from: data)
                else { return complete(key, token, .failure(.invalidOptions)) }
                do throws(ScriptHTTPError) { _ = try request.validated() }
                catch { return complete(key, token, .failure(error)) }
                guard lock.withLock({ active[key]?.token == token }) else { return }
                let cancel = executor.execute(request) { [weak self] result in
                    self?.complete(key, token, result)
                }
                // execute 可同步完成，也可能在返回取消句柄前被撤销。
                let revoked = lock.withLock {
                    if active[key]?.token == token { entry.cancel = cancel }
                    return entry.revoked
                }
                if revoked { cancel() }
            }
        }
    }

    private func complete(_ key: HTTPIdentity, _ token: UInt64, _ result: Result<ScriptHTTPResponse, ScriptHTTPError>) {
        let entry: Entry? = lock.withLock {
            guard active[key]?.token == token else { return nil }
            return remove(key, revoked: false)
        }
        guard let entry else { return }
        switch result {
        case .success(let response):
            do throws(ScriptHTTPError) { try response.checkSize() }
            catch { return entry.reply(HTTPReply.failure(error).encoded()) }
            entry.reply(HTTPReply.response(response).encoded())
        case .failure(let error): entry.reply(HTTPReply.failure(error).encoded())
        }
    }
}

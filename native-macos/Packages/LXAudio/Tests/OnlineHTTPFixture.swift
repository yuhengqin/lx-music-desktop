#if DEBUG
import Foundation
import LXDomain
import os
import Testing
@testable import LXAudio
@testable import LXNetwork

let onlineFixtures = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("Tests/Fixtures")

struct OnlineSong: Sendable {
    let intent: PlaybackIntent
    let request: SourceRequest

    init(_ id: String = "kw_6", script: String = "主源", generation: UInt64 = 1) throws {
        let json = #"{"id":"\#(id)","source":"kw","meta":{"songId":"\#(id)"}}"#
        let target = try ReleaseIdentity(musicInfo: LegacyJSON(Data(json.utf8)), quality: .k128)
        intent = try PlaybackIntent(attemptId: UUID().uuidString, target: target, queueVersion: 1,
                                    outputDevice: "离线", preloadId: nil)
        request = try SourceRequest(requestId: intent.attemptId, scriptId: script, scriptVersion: nil,
                                    scriptRevision: "1", generation: generation, action: .musicUrl,
                                    target: target, accountScope: "测试")
    }

    func result(_ path: String, expires: UInt64? = nil) throws -> SourceResult {
        try SourceResult(request: request, outcome: .musicUrl(url: "https://media.example.invalid" + path),
                         expiresAt: expires)
    }
}

struct OnlineHTTPFixture: Sendable {
    struct Record: Sendable {
        let url: URL
        let range: String?
        let ifRange: String?
        let header: String?
        let proxy: String?
        let port: Int?
    }

    let records = OSAllocatedUnfairLock(initialState: [Record]())
    let port: Int?
    init(port: Int? = nil) { self.port = port }

    var requests: [Record] { records.withLock { $0 } }

    func adapt(_ request: inout URLRequest, _ config: URLSessionConfiguration) throws {
        guard let url = request.url, ["source.example.invalid", "media.example.invalid"].contains(url.host),
              request.httpMethod == "GET", var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw ScriptHTTPError.invalidURL }
        let entry = Record(url: url, range: request.value(forHTTPHeaderField: "Range"),
                           ifRange: request.value(forHTTPHeaderField: "If-Range"),
                           header: request.value(forHTTPHeaderField: "X-Test"),
                           proxy: config.connectionProxyDictionary?["HTTPSProxy"] as? String,
                           port: config.connectionProxyDictionary?["HTTPSPort"] as? Int)
        records.withLock { $0.append(entry) }
        if let port {
            parts.scheme = "http"
            parts.host = "127.0.0.1"
            parts.port = port
            guard let local = parts.url, local.host == "127.0.0.1" else { throw ScriptHTTPError.invalidURL }
            request.url = local
            config.connectionProxyDictionary = [:]
        } else {
            config.protocolClasses = [OnlineMemoryHTTP.self]
        }
    }

    func player() -> OnlineStreamPlayer { OnlineStreamPlayer(adapter: adapt) }

    func resolve(_ request: SourceRequest) async throws -> SourceResult {
        let client = ScriptHTTPClient(adapter: adapt)
        let value = ScriptHTTPRequest(url: "https://source.example.invalid/source/play", timeout: 3000)
        let response: ScriptHTTPResponse = try await withCheckedThrowingContinuation { continuation in
            _ = client.execute(value) { continuation.resume(with: $0) }
        }
        guard response.statusCode == 200, let url = String(data: response.raw, encoding: .utf8)
        else { throw OnlinePlaybackError.invalidSource }
        return try SourceResult(request: request, outcome: .musicUrl(url: url), expiresAt: nil)
    }
}

final class OnlineMemoryHTTP: URLProtocol, @unchecked Sendable {
    private struct Routes: Decodable {
        struct Route: Decodable {
            let status: Int
            let bytes: Int?
            let delayMs: Int?
            let cutAfter: Int?
            let chunkBytes: Int?
            let intervalMs: Int?
            let text: String?
            let location: String?
            let range: Bool?
        }
        let routes: [String: Route]
    }
    private static let routes = Result {
        try JSONDecoder().decode(Routes.self, from: Data(contentsOf: onlineFixtures.appendingPathComponent("http-scenarios.json")))
    }
    static let stopped = OSAllocatedUnfairLock(initialState: Set<String>())
    static let hanging = OSAllocatedUnfairLock(initialState: Set<String>())
    private static let completions = OSAllocatedUnfairLock(initialState: [String: @Sendable () -> Void]())

    static func finishResponse(_ id: String) {
        let finish = completions.withLock { $0.removeValue(forKey: id) }
        finish?()
    }

    private let cancelled = OSAllocatedUnfairLock(initialState: false)

    // 与 P0-03 的 runtimeSignal(20) 逐字节对照，无外部样本时也可运行。
    static let wave: Data = {
        var data = Data("RIFF".utf8)
        func write<T: FixedWidthInteger>(_ n: T) {
            withUnsafeBytes(of: n.littleEndian) { data.append(contentsOf: $0) }
        }
        write(UInt32(320036))
        data.append(contentsOf: "WAVEfmt ".utf8)
        write(UInt32(16))
        write(UInt16(1))
        write(UInt16(1))
        write(UInt32(8000))
        write(UInt32(16000))
        write(UInt16(2))
        write(UInt16(16))
        data.append(contentsOf: "data".utf8)
        write(UInt32(320000))
        for index in stride(from: 44, to: 320044, by: 2) { write(Int16(sin(Double(index) * 0.1) * 300)) }
        return data
    }()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let route = try? Self.routes.get().routes[url.path] else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        if url.path == "/timeout" {
            if let id = request.value(forHTTPHeaderField: "X-Test") {
                _ = Self.hanging.withLock { $0.insert(id) }
            }
            return
        }
        var body = route.bytes.map { Data(repeating: 65, count: $0) } ?? route.text.map { Data($0.utf8) } ?? Self.wave
        let effects = url.query?.hasPrefix("effects") == true
        if effects { body = url.query == "effects44" ? effectWave44 : effectWave }
        if url.query == "effectsHold" {
            body.resetBytes(in: (44 + 48_000 * 4)..<(44 + 49_024 * 4))
        }
        if url.query == "effectsPitchSeek" {
            body.resetBytes(in: (44 + 48_000 * 4)..<(44 + 57_600 * 4))
        }
        if url.query == "effectsTail" { body = signalTail }
        if url.query == "effectsShort" { body = signal(rate: 48_000, frames: 13) }
        let headerOnly = ["effects8ch", "effectsLow", "effectsHigh"].contains(url.query)
        if headerOnly {
            let rate = url.query == "effectsLow" ? 7999 : (url.query == "effectsHigh" ? 192_001 : 48_000)
            body = signal(rate: rate, frames: 40_000, headerOnly: true, channels: url.query == "effects8ch" ? 8 : 2)
        }
        if url.query == "effectsBad" { body[0] = 0 }
        if url.query == "effectsLimit" { body = excessiveWaveHeader }
        if url.query == "truncated" { body = body.prefix(43) }
        var code = route.status
        var headers: [String: String] = [:]
        let range = request.value(forHTTPHeaderField: "Range")
        if url.query == "changedTag" { headers["ETag"] = range == nil ? "\"original\"" : "\"changed\"" }
        if url.query == "changed206Tag", let range {
            headers["ETag"] = range == "bytes=8192-" ? "\"A\"" : "\"B\""
        }
        if url.query == "get416" || (range != nil && url.query == "valid416") {
            code = 416
            headers["Content-Range"] = "bytes */\(body.count)"
        } else if let range, route.range == true {
            if let match = range.wholeMatch(of: /bytes=([0-9]+)-/), let start = Int(match.1), start < body.count {
                code = 206
                let first = url.query == "wrong" ? 0 : start
                let total = url.query == "wrongTotal" ? body.count + 2 : body.count
                let last = url.query == "wrongEnd" ? total - 2 : total - 1
                headers["Content-Range"] = "bytes \(first)-\(last)/\(total)"
                body = Data(body.dropFirst(start))
            } else {
                code = 416
                switch url.query {
                case "missing416": break
                case "changed416": headers["Content-Range"] = "bytes */\(body.count - 2)"
                case "malformed416": headers["Content-Range"] = "bytes */+\(body.count)"
                default: headers["Content-Range"] = "bytes */\(body.count)"
                }
            }
        }
        if code >= 300 { body = url.query == "large" ? Data("error".utf8) : Data() }
        if route.chunkBytes == nil || route.intervalMs != nil { headers["Content-Length"] = String(body.count) }
        if effects { headers["Content-Type"] = "audio/wav" }
        if headerOnly {
            let length = body[4..<8].reversed().reduce(0) { $0 << 8 | Int($1) }
            headers["Content-Length"] = String(length + 8)
        }
        headers["Location"] = route.location
        if url.query == "large" || (code == 206 && url.query == "large206") { headers["Content-Length"] = "5242881" }
        let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: headers)!
        if let location = route.location {
            let target = URLRequest(url: URL(string: location, relativeTo: url)!.absoluteURL)
            client?.urlProtocol(self, wasRedirectedTo: target, redirectResponse: response)
        }
        if let delay = route.delayMs {
            let data = body
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(delay)) { [self] in
                guard !cancelled.withLock({ $0 }) else { return }
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            }
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if headerOnly {
            client?.urlProtocol(self, didLoad: body.prefix(43))
            client?.urlProtocol(self, didLoad: body.suffix(1))
            return
        }
        if ["effectsTail", "effectsShort"].contains(url.query), let id = request.value(forHTTPHeaderField: "X-Test") {
            Self.completions.withLock { pending in
                pending[id] = { [self] in client?.urlProtocolDidFinishLoading(self) }
            }
            client?.urlProtocol(self, didLoad: body)
            return
        }
        if url.query == "effectsSlow" {
            let split = 44 + 4096 * 4
            let rest = body.dropFirst(split)
            client?.urlProtocol(self, didLoad: body.prefix(split))
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(250)) { [self] in
                guard !cancelled.withLock({ $0 }) else { return }
                client?.urlProtocol(self, didLoad: rest)
                client?.urlProtocolDidFinishLoading(self)
            }
            return
        }
        if url.query == "effectsHold", range == nil || range == "bytes=4140-" {
            // 先送出不完整首部，再填满有界队列。保持连接以检查取消和重复拖动。
            client?.urlProtocol(self, didLoad: body.prefix(13))
            client?.urlProtocol(self, didLoad: body.dropFirst(13).prefix(180_000))
            return
        }
        if url.query == "loseAll" || (url.query == "loseFirst" && range == nil) {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        if let cut = route.cutAfter, range == nil || url.query == "repeat" || url.query == "changed206Tag" {
            client?.urlProtocol(self, didLoad: body.prefix(effects ? cut + 1 : cut))
            if url.query == "eof" { client?.urlProtocolDidFinishLoading(self) }
            else {
                // 给 URLSession 的响应委托留出放行首块的时间，同步报错会丢弃尚未交付的数据。
                DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(30)) { [self] in
                    guard !cancelled.withLock({ $0 }) else { return }
                    client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
                }
            }
        } else if let size = route.chunkBytes {
            // 让委托分批收到无长度响应，避免 URLSession 一次合并全部数据。
            send(body, size, route.intervalMs ?? 1)
        } else {
            if !body.isEmpty { client?.urlProtocol(self, didLoad: body) }
            if url.query == "tail" {
                DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(150)) { [self] in
                    client?.urlProtocolDidFinishLoading(self)
                }
                return
            }
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    private func send(_ bytes: Data, _ size: Int, _ interval: Int) {
        guard !cancelled.withLock({ $0 }) else { return }
        client?.urlProtocol(self, didLoad: bytes.prefix(size))
        guard bytes.count > size else {
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(interval)) { [self] in
            send(bytes.dropFirst(size), size, interval)
        }
    }

    override func stopLoading() {
        cancelled.withLock { $0 = true }
        if let id = request.value(forHTTPHeaderField: "X-Test") {
            _ = Self.completions.withLock { $0.removeValue(forKey: id) }
            _ = Self.hanging.withLock { $0.remove(id) }
            _ = Self.stopped.withLock { $0.insert(id) }
        }
    }
}

func eventually(_ condition: () async -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while !(await condition()) {
        guard ContinuousClock.now < deadline else { throw ScriptHTTPError.timeout }
        try await Task.sleep(for: .milliseconds(2))
    }
}

extension OnlineStreamPlayer {
    // 同一次 actor 调用中耗尽当前缓存、观察等待并执行用户操作。
    // 分开的 await 会允许下一块 TCP 数据先完成恢复，改变要验证的事件顺序。
    func consumeToWaiting<T: Sendable>(
        then action: @Sendable (isolated OnlineStreamPlayer) -> T
    ) throws -> (Data, T) {
        let first = try render(maxFrames: 160000)
        #expect(!first.isEmpty && first.count < 320000)
        #expect(waiting)
        #expect(try render().isEmpty)
        return (first, action(self))
    }

    func load(_ path: String, options: OnlinePlaybackOptions = .init()) async throws {
        let song = try OnlineSong()
        select(song.intent, primary: song.request, options: options) { _ in try song.result(path) }
        await waitForDownload()
    }

    func drain() throws -> Data {
        var data = Data()
        while bufferedFrames > 0 {
            let chunk = try render()
            guard !chunk.isEmpty else { throw OnlinePlaybackError.interrupted }
            data.append(chunk)
        }
        return data
    }
}
#endif

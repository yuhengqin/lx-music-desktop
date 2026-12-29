import Foundation
import os
import Testing
@testable import LXNetwork

private final class PlatformMemoryHTTP: URLProtocol, @unchecked Sendable {
    static let started = OSAllocatedUnfairLock(initialState: Set<String>())
    static let stopped = OSAllocatedUnfairLock(initialState: Set<String>())
    static let searchCount = OSAllocatedUnfairLock(initialState: 0)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else { return }
        let path = url.path
        _ = Self.started.withLock { $0.insert(path) }
        var status = 200
        var headers = ["Set-Cookie": "local=1; Path=/", "Content-Type": "application/octet-stream"]
        var bytes = Data("正文".utf8)
        switch path {
        case "/hold", "/timeout": return
        case "/empty": bytes = Data()
        case "/limited":
            status = 429
            headers["Retry-After"] = "11"
            bytes = Data()
        case "/busy":
            status = 503
            headers["Retry-After"] = "Sun, 06 Nov 1994 08:49:37 GMT"
        case "/large429", "/large503", "/hold429", "/hold503":
            status = path.hasSuffix("429") ? 429 : 503
            if status == 503 { headers["Retry-After"] = "9" }
            if path.hasPrefix("/large") { headers["Content-Length"] = String(RequestGuard.maxResponseBytes + 1) }
        case "/eapi/batch":
            let count = Self.searchCount.withLock { $0 += 1; return $0 }
            status = count == 1 ? 400 : 200
            bytes = Data((count == 1 ? #"{"code":400,"message":"搜索结果空"}"# : #"{"code":200,"result":{"songCount":0}}"#).utf8)
        case "/missing": status = 404
        case "/oversize": headers["Content-Length"] = String(RequestGuard.maxResponseBytes + 1)
        case "/chunks": headers["Transfer-Encoding"] = "chunked"
        case "/redirect":
            status = 302
            headers["Location"] = "/followed"
        case "/offline":
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        default:
            let marker = request.value(forHTTPHeaderField: "X-Request") ?? "无"
            let cookie = request.value(forHTTPHeaderField: "Cookie") ?? "无"
            let auth = request.value(forHTTPHeaderField: "Authorization") ?? "无"
            bytes = Data("\(marker)/\(cookie)/\(auth)".utf8)
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        if status == 302 {
            let next = URLRequest(url: url.deletingLastPathComponent().appendingPathComponent("followed"))
            client?.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if path == "/oversize" || path.hasPrefix("/large") || path.hasPrefix("/hold") { return }
        if path == "/chunks" {
            for _ in 0..<80 { client?.urlProtocol(self, didLoad: Data(count: 65536)) }
            client?.urlProtocol(self, didLoad: Data([1]))
            return
        }
        client?.urlProtocol(self, didLoad: bytes)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {
        if let path = request.url?.path { _ = Self.stopped.withLock { $0.insert(path) } }
    }
}

private let testHost = "https://platform.example.invalid/"

private func localTransport() -> URLSessionPlatformTransport {
    URLSessionPlatformTransport { $0.protocolClasses = [PlatformMemoryHTTP.self] }
}

@Test("真实 URLSession 将网易主查的 HTTP 400 正文交还业务层，只补查一次")
func wyBadRequestTransport() async throws {
    let service = try PlatformService(transport: localTransport(), bridge: PlatformFixtures().engine)
    PlatformMemoryHTTP.searchCount.withLock { $0 = 0 }
    let page = try await service.searchMusic(.wy, query: "样曲", page: 3, limit: 20)
    #expect(page.list.isEmpty && page.page == 3)
    #expect(PlatformMemoryHTTP.searchCount.withLock { $0 } == 2)
}

@Test("429 与携带 Retry-After 的 503 在响应头到达时优先于声明超限和正文超时")
func rateLimitOnHeaders() async throws {
    let client = localTransport()
    for path in ["large429", "large503", "hold429", "hold503"] {
        let seconds: Double? = path.hasSuffix("429") ? nil : 9
        await #expect(throws: PlatformError.rateLimited(retryAfterSeconds: seconds), "\(path)") {
            try await client.send(.init(url: testHost + path, timeout: 1))
        }
    }
}

@Test("传输仅使用独占临时会话，无 Cookie、缓存或凭据，多任务不污染请求头")
func independentTransport() async throws {
    let proxy = try ScriptHTTPProxy(host: "proxy.example.invalid", port: 8090)
    let client = URLSessionPlatformTransport(proxy: proxy) { config in
        #expect(config.urlCache == nil && config.urlCredentialStorage == nil)
        #expect(config.httpCookieStorage == nil && !config.httpShouldSetCookies)
        #expect(config.connectionProxyDictionary?["HTTPProxy"] as? String == proxy.host)
        #expect(config.connectionProxyDictionary?["HTTPSPort"] as? Int == 8090)
        #expect(config.timeoutIntervalForRequest == 3 && config.timeoutIntervalForResource == 3)
        config.protocolClasses = [PlatformMemoryHTTP.self]
    }
    try await withThrowingTaskGroup(of: Void.self) { group in
        for i in 0..<16 {
            group.addTask {
                let body = try await client.send(.init(url: testHost + "echo", headers: ["X-Request": "\(i)"], timeout: 3)).body
                #expect(jsonString(body) == "\(i)/无/无")
            }
        }
        try await group.waitForAll()
    }
    #expect(try await jsonString(client.send(.init(url: testHost + "echo", timeout: 3)).body) == "无/无/无")
    for key in ["cookie", "Authorization", "CoOkIE2"] {
        await #expect(throws: PlatformError.network("平台请求地址或参数无效")) {
            try await client.send(.init(url: testHost, headers: [key: "测试"]))
        }
    }
    await #expect(throws: PlatformError.network("平台请求地址或参数无效")) {
        try await client.send(.init(url: "https://test@platform.example.invalid/"))
    }
}

@Test("传输超时、取消、响应体累计与声明上限均停止底层任务")
func platformTransportCancellation() async throws {
    let client = localTransport()
    let task = Task { try await client.send(.init(url: testHost + "hold", timeout: 5)) }
    for _ in 0..<100 where !PlatformMemoryHTTP.started.withLock({ $0.contains("/hold") }) {
        try await Task.sleep(for: .milliseconds(5))
    }
    let start = ContinuousClock.now
    task.cancel()
    await #expect(throws: PlatformError.cancelled) { try await task.value }
    #expect(ContinuousClock.now - start < .seconds(1))
    await #expect(throws: PlatformError.timeout) { try await client.send(.init(url: testHost + "timeout", timeout: 0.1)) }
    for path in ["oversize", "chunks"] {
        await #expect(throws: PlatformError.responseTooLarge, "\(path)") {
            try await client.send(.init(url: testHost + path, timeout: 2))
        }
    }
    let expected: Set<String> = ["/hold", "/timeout", "/oversize", "/chunks"]
    for _ in 0..<100 where !PlatformMemoryHTTP.stopped.withLock({ $0.isSuperset(of: expected) }) {
        try await Task.sleep(for: .milliseconds(5))
    }
    #expect(PlatformMemoryHTTP.stopped.withLock { $0.isSuperset(of: expected) })
}

@Test("传输区分空响应、限流、普通 HTTP 错误、重定向和网络中断")
func platformTransportErrors() async throws {
    let client = localTransport()
    let cases: [(String, PlatformError)] = [
        ("empty", .emptyResponse), ("limited", .rateLimited(retryAfterSeconds: 11)),
        ("busy", .rateLimited(retryAfterSeconds: 0)), ("missing", .httpStatus(404, nil)),
        ("redirect", .httpStatus(302, nil)), ("offline", .network("连接异常中断"))
    ]
    for (path, error) in cases {
        await #expect(throws: error) { try await client.send(.init(url: testHost + path, timeout: 1)) }
    }
    #expect(!PlatformMemoryHTTP.started.withLock { $0.contains("/followed") })
}

@Test("非法代理拒绝，Retry-After 支持整秒和 HTTP 日期")
func platformNetworkParameters() async throws {
    for host in ["", " ", "a:80", "http://example.invalid", "a@b", "host..test", "-bad", "bad/host"] {
        #expect(throws: PlatformError.proxyInvalid) { try URLSessionPlatformTransport(proxyHost: host, port: 8080) }
    }
    for port in [0, -1, 65536] {
        #expect(throws: PlatformError.proxyInvalid) { try URLSessionPlatformTransport(proxyHost: "localhost", port: port) }
    }
    let proxy = try ScriptHTTPProxy(host: "bad:port", port: 80)
    let transport = URLSessionPlatformTransport(proxy: proxy) { $0.protocolClasses = [PlatformMemoryHTTP.self] }
    await #expect(throws: PlatformError.proxyInvalid) { try await transport.send(.init(url: testHost)) }
    _ = try URLSessionPlatformTransport(proxyHost: "::1", port: 8000)
    let now = Date(timeIntervalSince1970: 784111767)
    #expect(PlatformHTTPResponse.retryAfterSeconds("Sun, 06 Nov 1994 08:49:37 GMT", now: now) == 10)
    #expect(PlatformHTTPResponse.retryAfterSeconds("Sun, 06 Nov 1994 08:49:37 GMT", now: now.addingTimeInterval(20)) == 0)
    #expect(PlatformHTTPResponse.retryAfterSeconds(" 23 ") == 23)
    #expect(PlatformHTTPResponse.retryAfterSeconds("0") == 0)
    for invalid in ["", "NaN", "-1", "+1", "1.5", "1e3", "00:00:00"] {
        #expect(PlatformHTTPResponse.retryAfterSeconds(invalid) == nil)
    }
}

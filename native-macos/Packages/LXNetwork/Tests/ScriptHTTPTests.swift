import Foundation
import os
import Testing
@testable import LXNetwork

private final class MemoryHTTP: URLProtocol, @unchecked Sendable {
    static let stopped = OSAllocatedUnfairLock(initialState: Set<String>())

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let url = request.url!
        let path = url.path
        let codes = ["/redirect301": 301, "/redirect302": 302, "/expired403": 403, "/missing": 404,
                     "/expired410": 410, "/error": 500]
        var status = codes[path] ?? 200
        var headers = ["X-Value": "1", "Content-Type":"application/octet-stream"]
        var data = Data("文本".utf8)
        switch path {
        case "/media.wav":
            if let range = request.value(forHTTPHeaderField: "Range") {
                status = range == "bytes=2-5" ? 206 : 416
                headers["Content-Range"] = status == 206 ? "bytes 2-5/320044" : "bytes */320044"
                data = Data(count: status == 206 ? 4 : 0)
            }
        case "/limit": data = Data(count: 5242880)
        case "/oversize": headers["Content-Length"] = "5242881"
        case "/chunked": headers["Transfer-Encoding"] = "chunked"
        case "/interrupted": headers["Content-Length"] = "320044"
        case "/timeout": return
        case "/redirect301", "/redirect302": headers["Location"] = "/media.wav"
        case "/json": data = Data(#"{"ok":true}"#.utf8)
        default: break
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        if status == 301 || status == 302 {
            let destination = URLRequest(url: url.deletingLastPathComponent().appendingPathComponent("media.wav"))
            client?.urlProtocol(self, wasRedirectedTo: destination, redirectResponse: response)
            data = Data()
        }
        if path == "/delayed" { Thread.sleep(forTimeInterval: 0.012) }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        switch path {
        case "/oversize": return
        case "/chunked":
            for _ in 0..<80 { client?.urlProtocol(self, didLoad: Data(count: 65536)) }
            client?.urlProtocol(self, didLoad: Data([1]))
            return
        case "/interrupted":
            client?.urlProtocol(self, didLoad: Data(count: 8192))
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
        case "/slow":
            for _ in 0..<3 {
                Thread.sleep(forTimeInterval: 0.005)
                client?.urlProtocol(self, didLoad: Data(count: 32768))
            }
            client?.urlProtocolDidFinishLoading(self)
        default:
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        if request.url?.host == "media.example.invalid" {
            _ = Self.stopped.withLock { $0.insert(request.url!.path) }
        }
    }
}

private func memoryClient() -> ScriptHTTPClient {
    ScriptHTTPClient { _, config in config.protocolClasses = [MemoryHTTP.self] }
}

private func fetch(_ client: ScriptHTTPClient, _ path: String, range: String? = nil,
                   timeout: Double = 3000) async throws -> ScriptHTTPResponse {
    let request = ScriptHTTPRequest(url: "https://media.example.invalid" + path,
                                    headers: range.map { ["Range": $0] } ?? [:], timeout: timeout)
    return try await withCheckedThrowingContinuation { continuation in
        _ = client.execute(request) { continuation.resume(with: $0) }
    }
}

private func scenarios(_ client: ScriptHTTPClient) async throws {
    for (path, code) in [("/redirect301",301), ("/redirect302",302), ("/expired403",403),
                         ("/missing",404), ("/expired410",410), ("/error",500)] {
        let response = try await fetch(client, path)
        #expect(response.statusCode == code)
        if code < 400 { #expect(response.headers["location"] == "/media.wav") }
    }
    let partial = try await fetch(client, "/media.wav", range: "bytes=2-5")
    #expect(partial.statusCode == 206 && partial.bytes == 4)
    #expect(partial.headers["content-range"]?.hasPrefix("bytes 2-5/") == true)
    #expect(try await fetch(client, "/media.wav", range: "bytes=9999999-").statusCode == 416)
    #expect(try await fetch(client, "/limit").bytes == 5242880)
    for path in ["/oversize", "/chunked"] {
        await #expect(throws: ScriptHTTPError.tooLarge, "\(path)") { try await fetch(client, path) }
    }
    await #expect(throws: ScriptHTTPError.timeout) { try await fetch(client, "/timeout", timeout: 100) }
    for path in ["/delayed", "/slow"] { #expect(try await fetch(client, path).bytes > 0) }
    await #expect(throws: ScriptHTTPError.network) { try await fetch(client, "/interrupted") }
}

@Test("内存 HTTP 状态、重定向、Range、流式超限、超时、中断和任务撤销")
func memoryScenarios() async throws {
    let client = memoryClient()
    try await scenarios(client)
    let response = try await fetch(client, "/json")
    #expect(response.raw == Data(#"{"ok":true}"#.utf8))
    #expect(response.headers["x-value"] == "1" && response.statusMessage == "OK")
    #expect(try await fetch(client, "/text").raw == Data("文本".utf8))
    let stopped = MemoryHTTP.stopped.withLock { $0 }
    #expect(stopped.isSuperset(of: ["/oversize", "/chunked", "/timeout"]))
}

@Test("代理快照与清理、请求编码、头部保护、传输前地址校验")
func requestConfiguration() async throws {
    let count = OSAllocatedUnfairLock(initialState: 0)
    let client = ScriptHTTPClient { request, config in
        let index = count.withLock { $0 += 1; return $0 }
        let proxy = config.connectionProxyDictionary
        if index == 1 {
            #expect(proxy?["HTTPProxy"] as? String == "proxy.invalid")
            #expect(proxy?["HTTPSProxy"] as? String == "proxy.invalid")
            #expect(proxy?["HTTPPort"] as? Int == 8888 && proxy?["HTTPSPort"] as? Int == 8888)
        } else {
            #expect(proxy?["HTTPProxy"] == nil && proxy?["HTTPSProxy"] == nil)
        }
        #expect(config.timeoutIntervalForRequest == 60 && config.timeoutIntervalForResource == 60)
        #expect(request.httpMethod == "GET")
        config.protocolClasses = [MemoryHTTP.self]
    }
    client.updateProxy(try ScriptHTTPProxy(host: "proxy.invalid", port: 8888))
    _ = try await fetch(client, "/json", timeout: 90000)
    client.updateProxy(nil)
    _ = try await fetch(client, "/text", timeout: .nan)
    let invalid = ScriptHTTPRequest(url: "http://127.1..")
    await #expect(throws: ScriptHTTPError.blocked) {
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<ScriptHTTPResponse, any Error>) in
            _ = client.execute(invalid) { c.resume(with: $0) }
        }
    }
    #expect(count.withLock { $0 } == 2)
    let url = "https://demo.invalid/path"
    let data = Data("q=%E4%B9%90".utf8)
    let post = try ScriptHTTPRequest(url: url, method: "post", headers: ["X-Test":"1"],
                                     timeout: 123.9, body: data, formEncoded: true).validated()
    #expect(post.httpMethod == "POST" && post.httpBody == data && post.timeoutInterval == 0.123)
    #expect(post.value(forHTTPHeaderField: "x-test") == "1")
    #expect(post.value(forHTTPHeaderField: "content-type") == "application/x-www-form-urlencoded")
    let get = try ScriptHTTPRequest(url: url, body: data, formEncoded: true).validated()
    #expect(get.url?.absoluteString == url + "?q=%E4%B9%90" && get.httpBody == nil)
    for headers in [["Host":"localhost"], ["X-Test":"a\r\nBad: 1"], ["Transfer-Encoding":"chunked"],
                    ["Content-Length":"2"], ["Proxy-Authorization":"1"], ["X":"a", "x":"b"]] {
        #expect(throws: ScriptHTTPError.invalidOptions) { try ScriptHTTPRequest(url: url, headers: headers).validated() }
    }
    #expect(throws: ScriptHTTPError.invalidOptions) { try ScriptHTTPRequest(url: url, method: "CONNECT").validated() }
}

@Test("取消与响应、超限和超时竞争只产生一次终态")
func transferRaces() async throws {
    let client = memoryClient()
    for path in ["/json", "/oversize", "/chunked", "/timeout"] {
        let counters = OSAllocatedUnfairLock(initialState: (calls: Array(repeating: 0, count: 8), cancellations: 0))
        let request = ScriptHTTPRequest(url: "https://demo.invalid" + path, timeout: 20)
        for i in 0..<8 {
            let cancel = client.execute(request) { _ in counters.withLock { $0.calls[i] += 1 } }
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(i * 4)) {
                cancel()
                cancel()
                counters.withLock { $0.cancellations += 1 }
            }
        }
        let deadline = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < deadline && counters.withLock({ $0.calls.contains(0) || $0.cancellations < 8 }) {
            try await Task.sleep(for: .milliseconds(5))
        }
        // 短暂留窗确认并发取消与超时不会触发第二次终态回调。
        try await Task.sleep(for: .milliseconds(30))
        let result = counters.withLock { $0 }
        #expect(result.cancellations == 8, "\(path)")
        #expect(result.calls == Array(repeating: 1, count: 8), "\(path)")
    }
}

@Test("宿主机真实 TCP 回环夹具", .enabled(if: ProcessInfo.processInfo.environment["LX_HTTP_FIXTURE_URL"] != nil))
func tcpFixture() async throws {
    let value = try #require(ProcessInfo.processInfo.environment["LX_HTTP_FIXTURE_URL"])
    let base = try #require(URL(string: value))
    let port = try #require(base.port)
    try #require(value == "http://127.0.0.1:\(port)" && (1...65535).contains(port))
    let client = ScriptHTTPClient { request, config in
        guard let url = request.url, ["media.example.invalid", "source.example.invalid"].contains(url.host),
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw ScriptHTTPError.invalidURL }
        parts.scheme = "http"
        parts.host = "127.0.0.1"
        parts.port = port
        request.url = parts.url
        config.connectionProxyDictionary = [:]
    }
    try await scenarios(client)
    let play = try await fetch(client, "/source/play")
    #expect(String(decoding: play.raw, as: UTF8.self) == "https://media.example.invalid/media.wav?id=play")
}

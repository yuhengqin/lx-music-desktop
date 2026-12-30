import Foundation
import os

public struct PlatformHTTPRequest: Sendable, Equatable {
    public let url: String
    public let method: String
    public let headers: [String: String]
    public let body: Data?
    public let timeout: TimeInterval
    // 只有需要判读业务错误码的搜索请求才保留 HTTP 400 正文。
    var inspectBadRequest = false
    // 外部短链和有备用接口的歌单需要读取响应头，仍禁止传输层自动重定向。
    var inspectOnlineStatus = false

    public init(url: String, method: String = "GET", headers: [String: String] = [:],
                body: Data? = nil, timeout: TimeInterval = 30) {
        self.url = url
        self.method = method
        self.headers = headers
        self.body = body
        self.timeout = timeout
    }

    func validated() throws -> URLRequest {
        guard timeout.isFinite, timeout > 0,
              !headers.keys.contains(where: { ["authorization", "cookie", "cookie2"].contains($0.lowercased()) }),
              let request = try? ScriptHTTPRequest(url: url, method: method, headers: headers,
                                                  timeout: timeout * 1000, body: body).validated(),
              request.url?.user == nil, request.url?.password == nil
        else { throw PlatformError.network("平台请求地址或参数无效") }
        return request
    }
}

public struct PlatformHTTPResponse: Sendable, Equatable {
    public let statusCode: Int
    public let headers: [String: String]
    public let body: Data

    public init(statusCode: Int = 200, headers: [String: String] = [:], body: Data) {
        self.statusCode = statusCode
        self.headers = headers
        self.body = body
    }

    public static func retryAfterSeconds(_ header: String?, now: Date = Date()) -> Double? {
        guard let value = header?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        if value.utf8.allSatisfy({ (48...57).contains($0) }), let seconds = Double(value), seconds.isFinite {
            return seconds
        }
        let parser = DateFormatter()
        parser.locale = Locale(identifier: "en_US_POSIX")
        parser.timeZone = TimeZone(secondsFromGMT: 0)
        parser.isLenient = false
        for pattern in ["EEE, dd MMM yyyy HH:mm:ss 'GMT'", "EEEE, dd-MMM-yy HH:mm:ss 'GMT'", "EEE MMM d HH:mm:ss yyyy"] {
            parser.dateFormat = pattern
            if let date = parser.date(from: value) { return max(0, date.timeIntervalSince(now)) }
        }
        return nil
    }

    var retryHeader: String? {
        headers.first { $0.key.lowercased() == "retry-after" }?.value
    }

    static func rateLimitError(status: Int, retryAfter: String?) -> PlatformError? {
        guard status == 429 || (status == 503 && retryAfter != nil) else { return nil }
        return .rateLimited(retryAfterSeconds: retryAfterSeconds(retryAfter))
    }

    func checked(inspectBadRequest: Bool = false) throws -> Self {
        if let error = Self.rateLimitError(status: statusCode, retryAfter: retryHeader) { throw error }
        if body.count > RequestGuard.maxResponseBytes { throw PlatformError.responseTooLarge }
        if inspectBadRequest && statusCode == 400 { return self }
        // 平台接口只读取完整响应。音频分段和用户脚本的 Range 请求使用各自的传输层。
        guard (200..<300).contains(statusCode), statusCode != 206 else { throw PlatformError.httpStatus(statusCode, nil) }
        guard !headers.keys.contains(where: { $0.lowercased() == "content-range" }) else {
            throw PlatformError.invalidResponse("平台仅返回了部分内容")
        }
        guard !body.isEmpty else { throw PlatformError.emptyResponse }
        return self
    }
}

public protocol PlatformHTTPTransport: Sendable {
    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse
}

public struct URLSessionPlatformTransport: PlatformHTTPTransport {
    private let proxy: ScriptHTTPProxy?
    private let configure: (@Sendable (URLSessionConfiguration) -> Void)?

    public init(proxy: ScriptHTTPProxy? = nil) {
        self.proxy = proxy
        self.configure = nil
    }

    public init(proxyHost: String, port: Int) throws {
        guard let proxy = try? ScriptHTTPProxy(host: proxyHost, port: port),
              Self.validHost(proxyHost) else { throw PlatformError.proxyInvalid }
        self.init(proxy: proxy)
    }

    init(proxy: ScriptHTTPProxy? = nil, configure: @escaping @Sendable (URLSessionConfiguration) -> Void) {
        self.proxy = proxy
        self.configure = configure
    }

    private static func validHost(_ host: String) -> Bool {
        if host.contains(":") {
            let literal = host.hasPrefix("[") && host.hasSuffix("]") ? String(host.dropFirst().dropLast()) : host
            var ip = in6_addr()
            return inet_pton(AF_INET6, literal, &ip) == 1
        }
        return host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { label in
            (1...63).contains(label.count) && !label.hasPrefix("-") && !label.hasSuffix("-")
                && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
        }
    }

    public func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        guard !Task.isCancelled else { throw PlatformError.cancelled }
        let value = try request.validated()
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = value.timeoutInterval
        config.timeoutIntervalForResource = value.timeoutInterval
        if let proxy {
            guard Self.validHost(proxy.host) else { throw PlatformError.proxyInvalid }
            config.connectionProxyDictionary = [
                "HTTPEnable": 1, "HTTPProxy": proxy.host, "HTTPPort": proxy.port,
                "HTTPSEnable": 1, "HTTPSProxy": proxy.host, "HTTPSPort": proxy.port
            ]
        }
        configure?(config)
        let transfer = PlatformTransfer()
        let session = URLSession(configuration: config, delegate: transfer, delegateQueue: nil)
        let task = session.dataTask(with: value)
        defer { session.invalidateAndCancel() }
        return try await withTaskCancellationHandler {
            let result = try await transfer.perform(task, timeout: value.timeoutInterval)
            guard !Task.isCancelled else { throw PlatformError.cancelled }
            if request.inspectOnlineStatus { return result }
            return try result.checked(inspectBadRequest: request.inspectBadRequest)
        } onCancel: {
            task.cancel()
        }
    }
}

// 数据仅在每个会话独占的串行委托队列上读写。计时器和委托通过锁竞争一次性完成权。
private final class PlatformTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private typealias Callback = CheckedContinuation<PlatformHTTPResponse, any Error>
    private let completion = OSAllocatedUnfairLock<Callback?>(initialState: nil)
    private let timer = DispatchSource.makeTimerSource(queue: .global())
    private var size = ResponseSizeGuard()
    private var body = Data()
    private var status: Int?
    private var headers = [String: String]()

    func perform(_ task: URLSessionDataTask, timeout: TimeInterval) async throws -> PlatformHTTPResponse {
        try await withCheckedThrowingContinuation { continuation in
            timer.schedule(deadline: .now() + timeout)
            timer.setEventHandler { [weak self] in self?.finish(.failure(.timeout), task) }
            completion.withLock { $0 = continuation }
            timer.activate()
            if Task.isCancelled { finish(.failure(.cancelled), task) }
            else { task.resume() }
        }
    }

    private func finish(_ result: Result<PlatformHTTPResponse, PlatformError>, _ task: URLSessionTask) {
        let callback = completion.withLock { current in
            defer { current = nil }
            return current
        }
        guard let callback else { return }
        timer.cancel()
        if case .failure = result { task.cancel() }
        callback.resume(with: result)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else {
            finish(.failure(.network("未收到 HTTP 响应")), dataTask)
            return completionHandler(.cancel)
        }
        status = http.statusCode
        for (key, value) in http.allHeaderFields {
            headers[String(describing: key).lowercased()] = String(describing: value)
        }
        if let error = PlatformHTTPResponse.rateLimitError(status: http.statusCode, retryAfter: headers["retry-after"]) {
            finish(.failure(error), dataTask)
            return completionHandler(.cancel)
        }
        do { try size.checkContentLength(headers) } catch {
            finish(.failure(.responseTooLarge), dataTask)
            return completionHandler(.cancel)
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard completion.withLock({ $0 != nil }) else { return }
        do { try size.addChunk(data.count) } catch {
            return finish(.failure(.responseTooLarge), dataTask)
        }
        body.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        if let error = error as? URLError {
            if error.code == .timedOut { return finish(.failure(.timeout), task) }
            if error.code == .cancelled { return finish(.failure(.cancelled), task) }
        }
        guard error == nil, let status else {
            return finish(.failure(.network("连接异常中断")), task)
        }
        finish(.success(PlatformHTTPResponse(statusCode: status, headers: headers, body: body)), task)
    }
}

import Foundation
import os

public struct ScriptHTTPProxy: Sendable {
    public let host: String
    public let port: Int

    public init(host: String, port: Int) throws(ScriptHTTPError) {
        guard !host.isEmpty, host.utf8.count <= 255, (1...65535).contains(port),
              host.utf8.allSatisfy({ $0 > 32 && $0 < 127 && !"/@?#".utf8.contains($0) })
        else { throw .invalidOptions }
        self.host = host
        self.port = port
    }
}

public final class ScriptHTTPClient: ScriptRequestExecutor {
    private let proxy = OSAllocatedUnfairLock<ScriptHTTPProxy?>(initialState: nil)
    // 仅包内测试可注入，调用位置必须在完整校验之后。
    typealias Adapter = @Sendable (inout URLRequest, URLSessionConfiguration) throws -> Void
    private let adapt: Adapter?

    public init() { adapt = nil }
    init(adapter: @escaping Adapter) { adapt = adapter }

    public func updateProxy(_ next: ScriptHTTPProxy?) { proxy.withLock { $0 = next } }

    public func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        do {
            var value = try request.validated()
            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.urlCredentialStorage = nil
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            config.timeoutIntervalForRequest = value.timeoutInterval
            config.timeoutIntervalForResource = value.timeoutInterval
            if let proxy = proxy.withLock({ $0 }) {
                config.connectionProxyDictionary = [
                    "HTTPEnable": 1, "HTTPProxy": proxy.host, "HTTPPort": proxy.port,
                    "HTTPSEnable": 1, "HTTPSProxy": proxy.host, "HTTPSPort": proxy.port
                ]
            }
            try adapt?(&value, config)
            let transfer = Transfer(completion)
            return transfer.start(value, config)
        } catch {
            let failure = error as? ScriptHTTPError ?? .invalidOptions
            DispatchQueue.global().async { completion(.failure(failure)) }
            return {}
        }
    }
}

// 每次传输独占会话，响应与数据回调由串行委托队列处理。取消和截止计时只竞争终态。
private final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let completion: OSAllocatedUnfairLock<ScriptHTTPCompletion?>
    private let timer = DispatchSource.makeTimerSource(queue: .global())
    private var size = ResponseSizeGuard()
    private var data = Data()
    private var headers = [String: String]()
    private var status: Int?

    init(_ completion: @escaping ScriptHTTPCompletion) {
        self.completion = OSAllocatedUnfairLock(initialState: completion)
    }

    func start(_ request: URLRequest, _ config: URLSessionConfiguration) -> ScriptHTTPCancel {
        let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let task = session.dataTask(with: request)
        timer.schedule(deadline: .now() + request.timeoutInterval)
        timer.setEventHandler { [weak self] in self?.finish(.failure(.timeout), task) }
        timer.activate()
        task.resume()
        session.finishTasksAndInvalidate()
        return { [weak self] in self?.finish(.failure(.cancelled), task) }
    }

    private func finish(_ result: Result<ScriptHTTPResponse, ScriptHTTPError>, _ task: URLSessionTask) {
        let callback = completion.withLock { current in
            defer { current = nil }
            return current
        }
        guard let callback else { return }
        timer.cancel()
        if case .failure = result { task.cancel() }
        callback(result)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else {
            finish(.failure(.network), dataTask)
            return completionHandler(.cancel)
        }
        status = http.statusCode
        for (key, value) in http.allHeaderFields {
            headers[String(describing: key).lowercased()] = String(describing: value)
        }
        do { try size.checkContentLength(headers) } catch {
            finish(.failure(error), dataTask)
            return completionHandler(.cancel)
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        guard completion.withLock({ $0 != nil }) else { return }
        do { try size.addChunk(chunk.count) } catch {
            return finish(.failure(error), dataTask)
        }
        data.append(chunk)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard error == nil, let status else {
            return finish(.failure((error as? URLError)?.code == .timedOut ? .timeout : .network), task)
        }
        // URLSession 不提供原始原因短语，优先保留旧协议常见的标准英文短语。
        let reasons = [200: "OK", 201: "Created", 204: "No Content", 206: "Partial Content",
                       301: "Moved Permanently", 302: "Found", 304: "Not Modified", 307: "Temporary Redirect",
                       308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
                       404: "Not Found", 410: "Gone", 416: "Range Not Satisfiable", 500: "Internal Server Error"]
        let response = ScriptHTTPResponse(statusCode: status, statusMessage: reasons[status] ??
            HTTPURLResponse.localizedString(forStatusCode: status), headers: headers, raw: data)
        finish(.success(response), task)
    }
}

import Foundation
import LXDomain
import LXNetwork

public struct OnlinePlaybackOptions: Sendable {
    public var headers: [String: String] = [:]
    public var proxy: ScriptHTTPProxy?
    public var timeoutMs = 25_000
    public var lowWaterFrames = 512
    public var highWaterFrames = 4096
    public var maxResumes = 2

    public init() {}
}

public enum OnlinePlaybackError: Error, Equatable, Sendable {
    case request(ScriptHTTPError), source(SourceErrorCode), invalidSource, expiredAddress
    case redirect(Int), forbidden, missing, gone, server(Int), http(Int)
    case rangeNotSatisfiable(Int), invalidRange, invalidResponse, invalidWAV, interrupted
}

struct MediaDownloader: Sendable {
    #if DEBUG
    // 仅供模块测试在校验后注入内存协议或回环适配器。
    typealias Adapter = @Sendable (inout URLRequest, URLSessionConfiguration) throws -> Void
    private let adapt: Adapter?

    init(adapt: Adapter? = nil) { self.adapt = adapt }
    #endif

    enum Part: Sendable {
        case response(HTTPURLResponse)
        case bytes(Data, ContinuousClock.Instant)
    }

    struct Transfer: Sendable {
        let parts: AsyncThrowingStream<Part, any Error>
        let cancel: @Sendable () -> Void
    }

    func open(_ address: String, offset: Int?, validator: String?, options: OnlinePlaybackOptions) throws -> Transfer {
        guard !options.headers.keys.contains(where: { ["range", "if-range", "accept-encoding"].contains($0.lowercased()) })
        else { throw ScriptHTTPError.invalidOptions }
        var headers = options.headers
        headers["Accept-Encoding"] = "identity"
        if let offset {
            headers["Range"] = "bytes=\(offset)-"
            headers["If-Range"] = validator
        }
        // validated 内部调用 RequestGuard.validateUserApiUrl，续传和拖动也重新校验。
        let validated = try ScriptHTTPRequest(url: address, headers: headers, timeout: Double(options.timeoutMs)).validated()
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = validated.timeoutInterval
        config.timeoutIntervalForResource = validated.timeoutInterval
        if let proxy = options.proxy {
            config.connectionProxyDictionary = [
                "HTTPEnable": 1, "HTTPProxy": proxy.host, "HTTPPort": proxy.port,
                "HTTPSEnable": 1, "HTTPSProxy": proxy.host, "HTTPSPort": proxy.port,
            ]
        }
        #if DEBUG
        var request = validated
        try adapt?(&request, config)
        #else
        let request = validated
        #endif
        guard request.value(forHTTPHeaderField: "Range") == offset.map({ "bytes=\($0)-" })
        else { throw OnlinePlaybackError.invalidRange }
        try Task.checkCancellation()
        let (parts, continuation) = AsyncThrowingStream<Part, any Error>.makeStream()
        let session = URLSession(configuration: config, delegate: Receiver(continuation), delegateQueue: nil)
        let task = session.dataTask(with: request)
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + request.timeoutInterval)
        timer.setEventHandler {
            continuation.finish(throwing: ScriptHTTPError.timeout)
            task.cancel()
        }
        timer.activate()
        task.resume()
        session.finishTasksAndInvalidate()
        return Transfer(parts: parts) {
            timer.cancel()
            task.cancel()
            continuation.finish()
        }
    }
}

// 每个 GET 独占一个串行委托队列。只在此队列上修改大小计数，跨线程终止由流的续体仲裁。
private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation
    private var size = ResponseSizeGuard()

    init(_ stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation) {
        self.stream = stream
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else {
            stream.finish(throwing: OnlinePlaybackError.invalidResponse)
            return completionHandler(.cancel)
        }
        // 非媒体响应只交付首部，由播放器结合请求范围和已知格式判定 416。
        guard http.statusCode == 200 || http.statusCode == 206 else {
            stream.yield(.response(http))
            stream.finish()
            return completionHandler(.cancel)
        }
        if let length = http.value(forHTTPHeaderField: "Content-Length") {
            do { try size.checkContentLength(["content-length": length]) }
            catch {
                stream.finish(throwing: error)
                return completionHandler(.cancel)
            }
        }
        stream.yield(.response(http))
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        do { try size.addChunk(data.count) }
        catch {
            stream.finish(throwing: error)
            return dataTask.cancel()
        }
        if !data.isEmpty { stream.yield(.bytes(data, .now)) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let error else { return stream.finish() }
        switch (error as? URLError)?.code {
        case .timedOut: stream.finish(throwing: ScriptHTTPError.timeout)
        case .networkConnectionLost: stream.finish(throwing: OnlinePlaybackError.interrupted)
        default: stream.finish(throwing: ScriptHTTPError.network)
        }
    }
}

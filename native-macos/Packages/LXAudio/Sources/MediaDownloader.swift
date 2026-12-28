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
    package var startWithRange = false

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
        let consumed: @Sendable () -> Void
    }

    func open(_ address: String, offset: Int?, validator: String?, options: OnlinePlaybackOptions,
              bounded: Bool = false, onFailure: (@Sendable (any Error) -> Void)? = nil) throws -> Transfer {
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
        // 消费者可能挂在 PCM 空间等待中，无法再调用 next() 取得流的终止错误。
        if bounded, let onFailure {
            continuation.onTermination = { termination in
                if case .finished(let error?) = termination { onFailure(error) }
            }
        }
        let gate = bounded ? ChunkGate(continuation) : nil
        let session = URLSession(configuration: config, delegate: Receiver(continuation, gate), delegateQueue: gate?.queue)
        let task = session.dataTask(with: request)
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + request.timeoutInterval)
        timer.setEventHandler {
            continuation.finish(throwing: ScriptHTTPError.timeout)
            gate?.close()
            task.cancel()
        }
        timer.activate()
        task.resume()
        session.finishTasksAndInvalidate()
        return Transfer(parts: parts, cancel: {
            timer.cancel()
            gate?.close()
            task.cancel()
            continuation.finish()
        }, consumed: { gate?.release() })
    }
}

// 一次只交付一片。挂起专用串行委托队列，不占用线程等待消费者，也不暂停或重启 GET。
// 取消、超时与消费确认可来自不同线程，锁内只移交片段和变更队列状态。
private final class ChunkGate: @unchecked Sendable {
    let queue = OperationQueue()
    private let stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation
    private let lock = NSLock()
    private var pending = Data()
    private var arrival = ContinuousClock.now
    private var closed = false

    init(_ stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation) {
        self.stream = stream
        queue.maxConcurrentOperationCount = 1
    }

    func receive(_ data: Data) {
        lock.withLock {
            guard !closed else { return }
            queue.isSuspended = true
            arrival = .now
            pending = data
            deliver()
        }
    }

    private func deliver() {
        let count = min(16 * 1024, pending.count)
        stream.yield(.bytes(Data(pending.prefix(count)), arrival))
        pending = count == pending.count ? Data() : pending.dropFirst(count)
    }

    func release() {
        lock.withLock {
            if pending.isEmpty { queue.isSuspended = false }
            else { deliver() }
        }
    }

    func close() {
        lock.withLock {
            closed = true
            pending = Data()
            queue.isSuspended = false
        }
    }
}

// 每个 GET 独占一个串行委托队列。只在此队列上修改大小计数，跨线程终止由流的续体仲裁。
private final class Receiver: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation
    private let gate: ChunkGate?
    private var size = ResponseSizeGuard()

    init(_ stream: AsyncThrowingStream<MediaDownloader.Part, any Error>.Continuation, _ gate: ChunkGate?) {
        self.gate = gate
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
        guard !data.isEmpty else { return }
        if let gate { gate.receive(data) }
        else { stream.yield(.bytes(data, .now)) }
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

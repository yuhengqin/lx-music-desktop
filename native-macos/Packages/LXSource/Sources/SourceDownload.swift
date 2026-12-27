import Foundation
import LXNetwork

struct SourceDownload: Sendable {
    let executor: any ScriptRequestExecutor
    var timeout = RequestGuard.maxRequestTimeoutMs

    func fetch(_ url: String) async throws -> Data {
        let request = ScriptHTTPRequest(url: url, timeout: Double(timeout))
        let validated = try request.validated()
        try Task.checkCancellation()
        // 即使执行器不回调或重复回调，仍只接收截止时间内的首个终态。
        let deadline = ContinuousClock.now + .seconds(validated.timeoutInterval)
        let (stream, sink) = AsyncStream<Result<ScriptHTTPResponse, ScriptHTTPError>>.makeStream(
            bufferingPolicy: .bufferingOldest(1))
        let timer = Task {
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            sink.yield(.failure(.timeout))
            sink.finish()
        }
        defer { timer.cancel(); sink.finish() }
        let cancel = executor.execute(request) { result in
            sink.yield(result)
            sink.finish()
        }
        var iterator = stream.makeAsyncIterator()
        guard let result = await iterator.next(), !Task.isCancelled else {
            cancel()
            throw ScriptHTTPError.cancelled
        }
        guard ContinuousClock.now < deadline else {
            cancel()
            throw ScriptHTTPError.timeout
        }
        let response = try result.get()
        try response.checkSize()
        guard response.statusCode == 200 else { throw SourceStorageError.httpStatus(response.statusCode) }
        return response.raw
    }
}

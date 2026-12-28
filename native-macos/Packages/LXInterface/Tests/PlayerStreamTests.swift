#if DEBUG
import Foundation
import Testing
@testable import LXAudio
@testable import LXInterface
@testable import LXPlayback

private let streamRoot = ProcessInfo.processInfo.environment["LX_FIXTURES_DIR"].map { URL(filePath: $0) }

private final class ControlledWAV: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            let url = try #require(request.url)
            let root = try #require(streamRoot)
            let data = try Data(contentsOf: root.appending(path: "runtime/20.wav"))
            let range = request.value(forHTTPHeaderField: "Range")
            let offset = range == nil ? 0 : 240044
            var headers = ["Content-Length": String(data.count - offset), "ETag": "\"C03\""]
            if let range {
                #expect(range == "bytes=240044-")
                #expect(request.value(forHTTPHeaderField: "If-Range") == "\"C03\"")
                headers["Content-Range"] = "bytes 240044-320043/320044"
            }
            let reply = try #require(HTTPURLResponse(url: url, statusCode: range == nil ? 200 : 206,
                                                     httpVersion: "HTTP/1.1", headerFields: headers))
            client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
            for start in stride(from: offset, to: data.count, by: 4093) {
                client?.urlProtocol(self, didLoad: data.subdata(in: start..<min(start + 4093, data.count)))
            }
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }

    override func stopLoading() {}
}

@Test("真实 B02 播放器经分块与 Range 接管，预载不抢播，每个流只消费一次起播", .enabled(if: streamRoot != nil))
@MainActor
func playerStreamHandoff() async throws {
    let root = try #require(streamRoot)
    let options = try PlayerOptions(arguments: ["--player-probe", "--headless", "--stream-port", "12345"], bundled: root)
    var streams: [OnlineStreamPlayer] = []
    let session = try PlayerSession(directory: FileManager.default.temporaryDirectory,
        clip: root.appending(path: "runtime/20.wav"), sourceMode: .memory, output: .offline,
        streamPort: options.streamPort) {
            let stream = OnlineStreamPlayer { request, configuration in
                #expect(request.url?.absoluteString == "http://media.example.invalid/media.wav")
                #expect(configuration.connectionProxyDictionary?["HTTPPort"] as? Int == 12345)
                configuration.protocolClasses = [ControlledWAV.self]
            }
            streams.append(stream)
            return stream
        }
    _ = try await PlayerProbe.run(options: options, session: session, panel: nil)
    #expect(streams.count == 2)
    for stream in streams {
        let events = await stream.events
        #expect(events.filter { $0 == .started }.count == 1)
        #expect(await stream.metrics.rangeRequests == 1)
        #expect(await stream.metrics.mediaRequests == 2)
    }
    #expect(session.driverStarts == 4)
    #expect(session.pcmPeak > 0)
}
#endif

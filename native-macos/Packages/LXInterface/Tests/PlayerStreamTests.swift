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

private final class StabilityWAV: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let root = try #require(streamRoot)
            let url = try #require(request.url)
            let range = try #require(request.value(forHTTPHeaderField: "Range"))
            #expect(range == "bytes=0-" || range == "bytes=2800044-")
            let offset = range == "bytes=0-" ? 0 : 2800044
            let data = try Data(contentsOf: root.appending(path: "runtime/180.wav"))
            let headers = ["Content-Length": String(data.count - offset), "ETag": "\"C06-180\"",
                           "Content-Range": "bytes \(offset)-2880043/2880044"]
            let reply = try #require(HTTPURLResponse(url: url, statusCode: 206, httpVersion: "HTTP/1.1",
                                                      headerFields: headers))
            client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data.subdata(in: offset..<data.count))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@MainActor
private final class SoakDevice: PlayerDevice {
    var selection: AudioDeviceSelection? = .device(uid: "test")
    var readyGeneration: UInt64? = 1
    var deviceState: AudioDeviceState = .idle
    var currentTime: Double? = 0
    func prepare() async throws {}
    func select(_ selection: AudioDeviceSelection) async throws { self.selection = selection }
    func startPlayback(validate: () throws -> Void) async throws -> UInt64 { try validate(); return 1 }
    func pause() {}
    func stop() {}
    func seek(to seconds: Double) async throws -> Double { currentTime = seconds; return seconds }
}

@Test("C05 模拟硬件时钟抖动，Range 流按播放进度消费，预载到曲终才接管", .enabled(if: streamRoot != nil))
@MainActor
func hardwareSoak() async throws {
    let root = try #require(streamRoot)
    var devices = [SoakDevice]()
    var streams = [OnlineStreamPlayer]()
    let session = try PlayerSession(directory: FileManager.default.temporaryDirectory,
        clip: root.appending(path: "runtime/180.wav"), sourceMode: .memory,
        output: .hardware(.init(selection: .device(uid: "test"))), streamPort: 12345, rangeStream: true,
        makeDevice: { _, _ in
            let device = SoakDevice()
            devices.append(device)
            return device
        }, makeStream: {
            let stream = OnlineStreamPlayer { _, config in config.protocolClasses = [StabilityWAV.self] }
            streams.append(stream)
            return stream
        })
    let id = try await session.importSource(root.appending(path: "scripts/valid.js"))
    try await session.selectSource(id)
    let list = try FixtureList.thousand.read(from: root)
    try session.play(list.playerQueue(localOnly: false, onlineLoop: true), at: 0)
    await session.waitForPreparation()
    let first = try #require(devices.first)
    let stream = try #require(streams.first)
    await stream.waitForDownload()
    #expect(await stream.bufferedFrames == 180 * 8000)
    // 模拟流暂时没有可读帧。设备继续走时，恢复后按未消费的偏移补读。
    await stream.pause()
    first.currentTime = 0.0625
    try await session.advance()
    #expect(session.snapshot.position == 0.0625 && session.streamFrames == 0 && session.renderedFrames == 0)
    await stream.resume()
    for time in [0.125, 0.125, 0.25, 171.0] {
        first.currentTime = time
        try await session.advance()
        await session.waitForPreparation()
        #expect(session.renderedFrames == Int(time * 8000))
        #expect(session.streamFrames == session.renderedFrames)
        #expect(await stream.bufferedFrames == Int((180 - time) * 8000))
    }
    #expect(session.preloadState == .ready && session.driverStarts == 1)
    // 硬件先到曲尾，最后九秒暂不可读。预载必须等到尾帧核对完成才能接管。
    await stream.pause()
    first.currentTime = 180
    try await session.advance()
    #expect(session.snapshot.index == 0 && session.driverStarts == 1)
    #expect(session.streamFrames == 171 * 8000)
    #expect(await stream.bufferedFrames == 9 * 8000)
    #expect(session.snapshot.position == session.snapshot.duration)
    await stream.resume()
    // 已到曲长但曲终尚未确认，C03 仍须驱动会话跨过交接点。
    try await PlayerProbe.progress(session, to: 180, index: 0, hardware: true)
    #expect(session.snapshot.index == 1)
    await session.waitForPreparation()
    #expect(session.streamFrames == 180 * 8000 && session.renderedFrames == session.streamFrames)
    #expect(await stream.events.contains(.ended))
    #expect(session.snapshot.index == 1 && session.driverStarts == 2)
    var events = StabilityEvents()
    events.consume(session.drainEvents())
    #expect(events.natural == 1 && events.invalid == 0)
    let second = try #require(devices.last)
    second.currentTime = 0.0625
    try await session.advance()
    #expect(session.streamFrames == 180 * 8000 + 500 && session.pcmPeak > 0)
    try await session.shutdown()
    #expect(session.activeTasks == 0 && session.retainedMedia == 0)
}

@Test("C06 首次 Range、定位、预载手动接管与十段音效走真实 B02", .enabled(if: streamRoot != nil))
@MainActor
func c06RangeInteraction() async throws {
    let root = try #require(streamRoot)
    let args = ["--stability-probe", "--mode", "interact", "--source-mode", "memory", "--stream-port", "12345",
                "--duration-seconds", "6", "--checkpoint-seconds", "1", "--effects", "--headless"]
    let options = try PlayerOptions(arguments: args, bundled: root)
    let session = try PlayerSession(directory: FileManager.default.temporaryDirectory,
        clip: root.appending(path: "runtime/180.wav"), sourceMode: .memory, output: .offline,
        streamPort: options.streamPort, effectsEnabled: true, rangeStream: true) {
            OnlineStreamPlayer { _, config in config.protocolClasses = [StabilityWAV.self] }
        }
    var checkpoints = 0, handoffs = 0
    let probe = StabilityProbe(try #require(options.stability), options: options, session: session, panel: nil) { data in
        let row = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        if row["kind"] as? String == "checkpoint" {
            checkpoints += 1
            #expect(row["checkpointIndex"] as? Int == checkpoints)
            #expect(row["scheduledSec"] as? Int == checkpoints)
        }
        handoffs = try #require(row["handoffCount"] as? Int)
    }
    try await probe.execute()
    #expect(checkpoints == 6 && handoffs >= 1)
    #expect(session.streamFrames == session.effectFrames && session.streamFrames > 28000)
    #expect(session.activeTasks == 0 && session.retainedMedia == 0)
}
// 只交付一段 PCM 并保持下载未结束。定位后的 Range 和纯缓冲用例都不发送首块。
private final class PendingWAV: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard request.value(forHTTPHeaderField: "Range") == nil else { return }
        do {
            let url = try #require(request.url)
            let root = try #require(streamRoot)
            let data = try Data(contentsOf: root.appending(path: "runtime/20.wav"))
            let reply = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Length": String(data.count), "ETag": "\"pending\""]))
            client?.urlProtocol(self, didReceive: reply, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data.prefix(64044))
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@Test("C06 下载中定位后立即切歌、缓冲中关闭均等待流退出", .enabled(if: streamRoot != nil),
      arguments: [true, false])
@MainActor
func c06StreamRetirement(_ seek: Bool) async throws {
    let root = try #require(streamRoot)
    var streams: [OnlineStreamPlayer] = []
    let session = try PlayerSession(directory: FileManager.default.temporaryDirectory,
        clip: root.appending(path: "runtime/20.wav"), sourceMode: .memory, output: .offline,
        streamPort: 12345, rangeStream: !seek) {
            let stream = OnlineStreamPlayer { _, config in config.protocolClasses = [PendingWAV.self] }
            streams.append(stream)
            return stream
        }
    let id = try await session.importSource(root.appending(path: "scripts/valid.js"))
    try await session.selectSource(id)
    let list = try FixtureList.thousand.read(from: root)
    try session.play(list.playerQueue(localOnly: false), at: 1)
    if seek {
        await session.waitForPreparation()
        let first = try #require(streams.first)
        #expect(await first.producerCount == 1)
        try await session.seek(to: 15)
        try session.skip(1)
    }
    let deadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < deadline {
        if streams.count == (seek ? 2 : 1), let last = streams.last, await last.metrics.mediaRequests > 0 { break }
        try await Task.sleep(for: .milliseconds(5))
    }
    #expect(streams.count == (seek ? 2 : 1))
    if !seek {
        #expect(session.snapshot.state == .loading)
        #expect(await streams.first?.metrics.mediaRequests == 1)
    }
    try await session.shutdown()
    #expect(session.activeTasks == 0 && session.retainedMedia == 0)
    for stream in streams {
        #expect(await stream.producerCount == 0)
        #expect(await stream.state == .cancelled)
    }
}
#endif

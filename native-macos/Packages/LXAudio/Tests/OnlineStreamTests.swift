#if DEBUG
import Foundation
import LXDomain
import LXNetwork
import Testing
@testable import LXAudio

@Suite("在线媒体传输与离线消费")
struct OnlineStreamTests {
    private let wave = OnlineMemoryHTTP.wave

    private func fullAndSeek(_ http: OnlineHTTPFixture) async throws {
        let player = http.player()
        try await player.load("/media.wav")
        let first = await player.metrics
        #expect(first.sourceRequests == 1 && first.mediaRequests == 1)
        #expect(first.bytesReceived == wave.count && first.rangeRequests == 0)
        let firstByte = try #require(first.firstByteMs)
        #expect(firstByte >= 0)
        print("完整媒体首字节耗时（毫秒）", firstByte)
        #expect(try await player.drain() == wave.dropFirst(44))
        let pcm = await player.pcm
        #expect(pcm.frames == 160000 && pcm.channels == 1 && pcm.sampleRate == 8000)
        #expect(pcm.peak > 0 && pcm.duration == 20)

        try await player.seek(toByte: wave.count)
        await player.waitForDownload()
        #expect(await player.failure == .rangeNotSatisfiable(wave.count))
        #expect(await player.state == .seekRejected)
        #expect(await player.events.last == .seekRejected)
        #expect(await player.metrics.rangeRequests == 0)
        try await player.seek(toByte: 160044)
        await player.waitForDownload()
        #expect(await player.failure == nil)
        #expect(try await player.drain() == wave.dropFirst(160044))
        #expect(await player.pcm.frames == 80000)
        let metrics = await player.metrics
        #expect(metrics.mediaRequests == 3 && metrics.sourceRequests == 1)
        #expect(metrics.rangeRequests == 1 && metrics.resumeRangeRequests == 0)
        #expect(metrics.duplicateBytes == 160000 && metrics.bytesReceived == 480044)
        #expect(http.requests.map(\.range) == [nil, "bytes=320044-", "bytes=160044-"])
        try await player.seek(toByte: 0)
        await player.waitForDownload()
        #expect(http.requests.last?.range == "bytes=0-")
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(await player.metrics.duplicateBytes == 480044)
    }

    private func slow(_ http: OnlineHTTPFixture) async throws {
        let player = http.player()
        try await player.load("/delayed")
        let ttft = try #require(await player.metrics.firstByteMs)
        #expect(ttft >= 110)
        print("延迟媒体首字节耗时（毫秒）", ttft)
        #expect(try await player.drain() == wave.dropFirst(44))
        try await checkRefill(player, pauseBeforeRecovery: true)
        try await checkRefill(player, pauseBeforeRecovery: false)
    }

    private func checkRefill(_ player: OnlineStreamPlayer, pauseBeforeRecovery: Bool) async throws {
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request) { _ in try song.result("/slow") }
        try await eventually { await player.bufferedFrames >= 4096 }
        let (first, _) = try await player.consumeToWaiting { stream in
            if pauseBeforeRecovery { stream.pause() }
        }
        await player.waitForDownload()
        var second = Data()
        if !pauseBeforeRecovery {
            // 先恢复时第二次读取会消费真实数据，必须一起比对。
            second = try await player.render()
            #expect(!second.isEmpty)
            await player.pause()
        }
        #expect(await player.paused)
        #expect(try await player.render().isEmpty)
        await player.resume()
        #expect(try await first + second + player.drain() == wave.dropFirst(44))
        let metrics = await player.metrics
        #expect(metrics.waitingCount == 1 && metrics.recoveryCount == 1)
        #expect(metrics.mediaRequests == 1 && metrics.sourceRequests == 1)
        let transition: [OnlinePlaybackEvent] = pauseBeforeRecovery ? [.paused, .recovered] : [.recovered, .paused]
        let expected: [OnlinePlaybackEvent] = [.selected, .resolved, .ready, .started, .waiting] + transition + [.resumed, .ended]
        #expect(await player.events == expected)
    }

    private func interrupted(_ http: OnlineHTTPFixture, path: String = "/interrupted") async throws {
        let player = http.player()
        try await player.load(path)
        #expect(await player.failure == nil)
        #expect(http.requests.map(\.range) == [nil, "bytes=8192-"])
        let metrics = await player.metrics
        #expect(metrics.sourceRequests == 1 && metrics.mediaRequests == 2)
        #expect(metrics.rangeRequests == 1 && metrics.resumeRangeRequests == 1)
        #expect(metrics.bytesReceived == wave.count && metrics.duplicateBytes == 0 && metrics.skippedBytes == 0)
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(await player.pcm.frames == 160000)
        #expect(await player.events == [.selected, .resolved, .ready, .started, .ended])
    }

    private func statuses(_ http: OnlineHTTPFixture, query: String = "") async throws {
        let paths: [(String, OnlinePlaybackError)] = [
            ("/redirect301", .redirect(301)), ("/redirect302", .redirect(302)),
            ("/expired403", .forbidden), ("/missing", .missing), ("/expired410", .gone), ("/error", .server(500)),
        ]
        let player = http.player()
        for (path, error) in paths {
            try await player.load(path + query)
            #expect(await player.failure == error)
            let metrics = await player.metrics
            #expect(metrics.sourceRequests == 1 && metrics.mediaRequests == 1)
            #expect(metrics.firstByteMs == nil && metrics.bytesReceived == 0)
            #expect(await player.events.last == .failed)
            if error == .gone { #expect(await player.events.suffix(2) == [.expired, .failed]) }
            #expect(await player.pcm.frames == 0)
        }
        #expect(http.requests.map(\.url.path) == paths.map(\.0))
    }

    private func source(_ http: OnlineHTTPFixture) async throws {
        let player = http.player()
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request, resolve: http.resolve)
        await player.waitForDownload()
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(http.requests.map(\.url.path) == ["/source/play", "/media.wav"])
        #expect(http.requests.last?.url.query == "id=play")
        let metrics = await player.metrics
        #expect(metrics.sourceRequests == 1 && metrics.mediaRequests == 1 && metrics.bytesReceived == wave.count)
    }

    @Test("完整 WAV 的帧数、字节、首字节与 416 后重新定位到 206")
    func seek() async throws {
        if let fixtures {
            #expect(wave == (try Data(contentsOf: fixtures.appendingPathComponent("runtime/20.wav"))))
        }
        try await fullAndSeek(.init())
    }

    @Test("首字节延迟和慢流低水位合并等待，暂停后由用户恢复")
    func buffering() async throws { try await slow(.init()) }

    @Test("数据全部消费后才收到结束通知，不误记等待或重复起播")
    func tail() async throws {
        let player = OnlineHTTPFixture().player()
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request) { _ in try song.result("/media.wav?tail") }
        try await eventually { await player.bufferedFrames == 160000 }
        #expect(await player.sampleRate == 8000)
        #expect(await player.channels == 1)
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(try await player.render().isEmpty)
        await player.waitForDownload()
        #expect(await player.state == .ended)
        #expect(await player.metrics.waitingCount == 0)
        #expect(await player.events == [.selected, .resolved, .ready, .started, .ended])
    }

    @Test("跨包首部、半帧与坏首部按实际内容处理")
    func fragments() throws {
        var decoder = OnlineWAV()
        try decoder.append(wave.prefix(19))
        #expect(decoder.available == 0)
        try decoder.append(wave[19..<47])
        #expect(try decoder.read(1) == wave[44..<46])
        try decoder.append(wave.dropFirst(47))
        #expect(try decoder.read(159999) == wave.dropFirst(46))
        #expect(decoder.pcm.frames == 160000)
        var invalid = OnlineWAV()
        #expect(throws: OnlinePlaybackError.invalidWAV) { try invalid.append(Data(count: 44)) }
    }

    @Test("连接断开和提前结束均在偏移 8192 续传，完整比对所有采样")
    func resume() async throws {
        try await interrupted(.init())
        try await interrupted(.init(), path: "/interrupted?eof")
    }

    @Test("重定向和失效状态只发一次请求")
    func errors() async throws { try await statuses(.init()) }

    @Test("错误状态优先于超限声明，错误正文不进入传输流")
    func oversizedErrors() async throws {
        let http = OnlineHTTPFixture()
        try await statuses(http, query: "?large")
        let transfer = try MediaDownloader(adapt: http.adapt).open(
            "https://media.example.invalid/expired410?large", offset: nil, validator: nil, options: .init())
        defer { transfer.cancel() }
        var codes = [Int]()
        for try await part in transfer.parts {
            switch part {
            case .response(let response): codes.append(response.statusCode)
            case .bytes: Issue.record("不应接收错误正文")
            }
        }
        #expect(codes == [410])
    }

    @Test("仅已确认格式和长度的越界 Range 可从 416 恢复")
    func invalid416() async throws {
        for query in ["get416", "missing416", "malformed416", "changed416", "valid416"] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            try await player.load("/media.wav?" + query)
            if query != "get416" {
                let offset = query == "valid416" ? 44 : wave.count
                try await player.seek(toByte: offset)
                await player.waitForDownload()
                #expect(http.requests.map(\.range) == [nil, "bytes=\(offset)-"])
            } else {
                #expect(http.requests.map(\.range) == [nil])
            }
            #expect(await player.failure == .invalidRange)
            #expect(await player.state == .failed)
            #expect(await !player.events.contains(.seekRejected))
            await #expect(throws: OnlinePlaybackError.invalidRange) { try await player.seek(toByte: 44) }
        }
        let url = try #require(URL(string: "https://media.example.invalid/media.wav"))
        var decoder = OnlineWAV()
        let initial = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                   headerFields: ["Content-Length": "20"]))
        try decoder.accept(initial, range: nil)
        try decoder.append(wave.prefix(20))
        let response = try #require(HTTPURLResponse(url: url, statusCode: 416, httpVersion: nil,
                                                    headerFields: ["Content-Range": "bytes */20"]))
        #expect(throws: OnlinePlaybackError.invalidRange) { try decoder.accept(response, range: 20) }

        var known = OnlineWAV()
        try known.append(wave.prefix(44))
        try known.seek(to: wave.count)
        for total in ["0", "5242881", "18446744073709551616", "320044, bytes */320044"] {
            let invalid = try #require(HTTPURLResponse(url: url, statusCode: 416, httpVersion: nil,
                                                       headerFields: ["Content-Range": "bytes */" + total]))
            #expect(throws: OnlinePlaybackError.invalidRange) { try known.accept(invalid, range: wave.count) }
        }

        let downloader = MediaDownloader { request, config in
            config.protocolClasses = [OnlineMemoryHTTP.self]
            request.setValue(nil, forHTTPHeaderField: "Range")
        }
        #expect(throws: OnlinePlaybackError.invalidRange) {
            try downloader.open(url.absoluteString, offset: wave.count, validator: nil, options: .init()).cancel()
        }
    }

    @Test("异常 206 终点、总长、实体和超限声明均不得拼接")
    func invalid206() async throws {
        for query in ["wrongEnd", "wrongTotal", "changedTag", "large206"] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            try await player.load("/interrupted?" + query)
            #expect(await player.failure == (query == "large206" ? .request(.tooLarge) : .invalidRange))
            #expect(http.requests.map(\.range) == [nil, "bytes=8192-"])
            if query == "changedTag" { #expect(http.requests.last?.ifRange == "\"original\"") }
            #expect(await player.metrics.bytesReceived == 8192)
            #expect(await player.metrics.rangeRequests == 0)
        }
    }

    @Test("直接消费传输流，区分恰好 5 MiB、声明超限和无长度分块超限")
    func transferLimits() async throws {
        let http = OnlineHTTPFixture()
        let limit = RequestGuard.maxResponseBytes
        for path in ["/limit", "/oversize", "/chunked"] {
            let transfer = try MediaDownloader(adapt: http.adapt).open(
                "https://media.example.invalid" + path, offset: nil, validator: nil, options: .init())
            defer { transfer.cancel() }
            var count = 0, chunks = 0
            var status: Int?
            var failure: ScriptHTTPError?
            do {
                for try await part in transfer.parts {
                    switch part {
                    case .response(let response):
                        status = response.statusCode
                        let length = response.value(forHTTPHeaderField: "Content-Length")
                        #expect(length == (path == "/chunked" ? nil : String(limit)))
                    case .bytes(let bytes, _):
                        count += bytes.count
                        chunks += 1
                    }
                }
            } catch let error as ScriptHTTPError { failure = error }
            #expect(status == (path == "/oversize" ? nil : 200))
            #expect(failure == (path == "/limit" ? nil : .tooLarge))
            if path == "/chunked" {
                // URLSession 可以合并相邻分块，包含超限字节的整个委托块都会被拒绝。
                #expect(chunks > 1)
                #expect((1...limit).contains(count))
            } else {
                #expect(count == (path == "/oversize" ? 0 : limit))
            }
        }
    }

    @Test("拒绝截断、非 PCM16、错误帧对齐及异常 RIFF 和数据块长度")
    func malformedWAV() async throws {
        let player = OnlineHTTPFixture().player()
        try await player.load("/media.wav?truncated")
        #expect(await player.failure == .invalidWAV)
        #expect(await player.bufferedFrames == 0)
        #expect(throws: OnlinePlaybackError.invalidWAV) { try OnlineWAV.Format(wave.prefix(43)) }
        let corruptions: [(Int, [UInt8])] = [
            (20, [3]), (34, [24]), (32, [4]), (40, [1]), (4, [0]), (40, [254, 255, 255, 255]),
        ]
        for (offset, replacement) in corruptions {
            var header = Data(wave.prefix(44))
            header.replaceSubrange(offset..<(offset + replacement.count), with: replacement)
            var decoder = OnlineWAV()
            #expect(throws: OnlinePlaybackError.invalidWAV) { try decoder.append(header) }
            #expect(decoder.available == 0)
        }
    }

    @Test("脚本通过受控客户端取址，媒体保留查询参数")
    func resolve() async throws { try await source(.init()) }

    @Test("超时取消底层传输，无后续请求或残留等待")
    func timeout() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        var options = OnlinePlaybackOptions()
        let id = UUID().uuidString
        options.headers = ["X-Test": id]
        options.timeoutMs = 100
        try await player.load("/timeout", options: options)
        #expect(await player.failure == .request(.timeout))
        try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(id) } }
        #expect(!OnlineMemoryHTTP.hanging.withLock { $0.contains(id) })
        #expect(await player.waiting == false)
        #expect(http.requests.count == 1)
    }

    @Test("拒绝越权地址、伪造路由和 Range，限制声明大小")
    func guardRequests() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request) { request in
            try SourceResult(request: request, outcome: .musicUrl(url: "http://127.0.0.1/media.wav"), expiresAt: nil)
        }
        await player.waitForDownload()
        #expect(await player.failure == .request(.blocked))
        for name in ["Host", "rAnGe", "Proxy-Authorization", "Accept-Encoding"] {
            var options = OnlinePlaybackOptions()
            options.headers = [name: "无效"]
            try await player.load("/media.wav", options: options)
            #expect(await player.failure == .request(.invalidOptions))
        }
        #expect(http.requests.isEmpty)
        try await player.load("/media.wav?large")
        #expect(await player.failure == .request(.tooLarge))
    }

    @Test("代理和请求头按选曲快照传递，续传不串用")
    func proxy() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        var options = OnlinePlaybackOptions()
        options.proxy = try ScriptHTTPProxy(host: "proxy.invalid", port: 7890)
        options.headers = ["X-Test": "A"]
        await player.select(song.intent, primary: song.request, options: options) { _ in try song.result("/interrupted") }
        options.proxy = nil
        options.headers = ["X-Test": "B"]
        await player.waitForDownload()
        try await player.load("/media.wav", options: options)
        #expect(http.requests.map(\.proxy) == ["proxy.invalid", "proxy.invalid", nil])
        #expect(http.requests.map(\.port) == [7890, 7890, nil])
        #expect(http.requests.map(\.header) == ["A", "A", "B"])
    }

    @Test("连续断流有界退避，错位或忽略 Range 不重复拼接")
    func retryLimit() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let start = ContinuousClock.now
        try await player.load("/interrupted?repeat")
        #expect(start.duration(to: .now) >= .milliseconds(145))
        #expect(await player.failure == .interrupted)
        #expect(http.requests.map(\.range) == [nil, "bytes=8192-", "bytes=16384-"])
        #expect(await player.metrics.resumeRangeRequests == 2)
        for path in ["/interrupted?wrong", "/delayed"] {
            try await player.load(path)
            if path == "/delayed" {
                try await player.seek(toByte: 44)
                await player.waitForDownload()
            }
            #expect(await player.failure == .invalidRange)
            #expect(await player.metrics.rangeRequests == 0)
            #expect(await player.metrics.duplicateBytes == 0)
        }
    }

    @Test("宿主机真实 TCP 回环在线播放", .enabled(if: ProcessInfo.processInfo.environment["LX_HTTP_FIXTURE_URL"] != nil))
    func tcp() async throws {
        let base = try #require(ProcessInfo.processInfo.environment["LX_HTTP_FIXTURE_URL"])
        let port = try #require(URL(string: base)?.port)
        try #require((1...65535).contains(port) && base == "http://127.0.0.1:\(port)")
        try await fullAndSeek(.init(port: port))
        try await slow(.init(port: port))
        try await interrupted(.init(port: port))
        for _ in 0..<5 {
            let http = OnlineHTTPFixture(port: port)
            let player = http.player()
            try await player.load("/interrupted?immediate")
            #expect(await player.failure == nil)
            #expect(http.requests.count == 2)
            let received = await player.metrics
            #expect(received.resumeRangeRequests == 1 && received.bytesReceived == wave.count)
            #expect(received.duplicateBytes == 0 && received.skippedBytes == 0)
            #expect(try await player.drain() == wave.dropFirst(44))
        }
        try await statuses(.init(port: port))
        try await source(.init(port: port))
        let player = OnlineHTTPFixture(port: port).player()
        var options = OnlinePlaybackOptions()
        options.timeoutMs = 100
        try await player.load("/timeout", options: options)
        #expect(await player.failure == .request(.timeout))
    }

    @Test("首块送达前断流从零续传，仍受重试上限约束", arguments: [0, 1, 2])
    func interruptedBeforeFirstByte(limit: Int) async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        var options = OnlinePlaybackOptions()
        options.maxResumes = limit
        try await player.load("/interrupted?loseAll", options: options)
        #expect(await player.failure == .interrupted)
        #expect(http.requests.map(\.range) == [nil] + Array(repeating: "bytes=0-", count: limit))
        #expect(await player.metrics.bytesReceived == 0)
        guard limit > 0 else { return }
        try await player.load("/interrupted?loseFirst", options: options)
        #expect(await player.failure == nil)
        #expect(http.requests.suffix(2).map(\.range) == [nil, "bytes=0-"])
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(await player.metrics.sourceRequests == 1)
        #expect(await player.metrics.duplicateBytes == 0)
    }

    @Test("首次 206 获得 ETag 后第二次续传携带 If-Range 并拒绝变更实体")
    func validatorCapturedFrom206() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        try await player.load("/interrupted?changed206Tag")
        #expect(await player.failure == .invalidRange)
        #expect(http.requests.map(\.range) == [nil, "bytes=8192-", "bytes=16384-"])
        #expect(http.requests.map(\.ifRange) == [nil, nil, "\"A\""])
    }

    @Test("尾部完成通知到达前暂停，进入 ended 后清除暂停且 resume 不追加事件")
    func pauseBeforeTailCompletion() async throws {
        let player = OnlineHTTPFixture().player()
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request) { _ in try song.result("/media.wav?tail") }
        try await eventually { await player.bufferedFrames == 160000 }
        #expect(try await player.drain() == wave.dropFirst(44))
        #expect(await player.state == .playing)
        await player.pause()
        await player.waitForDownload()
        #expect(await player.state == .ended)
        await player.resume()
        let events = await player.events
        #expect(events.contains(.ended))
        #expect(!events.contains(.resumed))
    }
}
#endif

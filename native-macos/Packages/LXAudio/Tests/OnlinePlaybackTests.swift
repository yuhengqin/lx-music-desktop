#if DEBUG
import Foundation
import LXDomain
import LXNetwork
import os
import Testing
@testable import LXAudio

private struct ExpectedPlayback: Decodable {
    struct Scenario: Decodable {
        let name: String
        let target: String?
        let events: [String]
        let sourceRequests: Int?
        let mediaRequests: Int?
        enum CodingKeys: String, CodingKey { case name = "case", target, events, sourceRequests, mediaRequests }
    }
    let playback: [Scenario]

    static func read() throws -> [Scenario] {
        let path = onlineFixtures.appendingPathComponent("expected-events.json")
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: path)).playback
    }
}

// 故意忽略取消，按测试指定顺序送达旧脚本结果。
private actor LateSource {
    private var pending: [String: CheckedContinuation<Void, Never>] = [:]
    private(set) var returned: [String] = []

    func resolve(_ song: OnlineSong) async throws -> SourceResult {
        let id = song.intent.attemptId
        await withCheckedContinuation { pending[id] = $0 }
        returned.append(id)
        return try song.result("/media.wav?id=" + id)
    }

    func has(_ song: OnlineSong) -> Bool { pending[song.intent.attemptId] != nil }
    func send(_ song: OnlineSong) { pending.removeValue(forKey: song.intent.attemptId)?.resume() }
}

@Suite("在线取址与播放目标")
struct OnlinePlaybackTests {
    @Test("逐项核对冷播、缓存、首源失败和永久失效的事件、请求与最终发行")
    func scenarios() async throws {
        let rows = try ExpectedPlayback.read().filter { $0.name != "rapidSwitch" }
        #expect(rows.map(\.name) == ["cold", "urlCacheHit", "firstSourceFailed", "expired"])
        for row in rows {
            let http = OnlineHTTPFixture()
            let player = http.player()
            let primary = try OnlineSong()
            let backup = try OnlineSong("kw_12", script: "备用")
            let cached = row.name == "urlCacheHit" ? try OnlineSong().result("/media.wav?cached") : nil
            let calls = OSAllocatedUnfairLock(initialState: [SourceRequest]())
            await player.select(primary.intent, primary: primary.request, fallback: backup.request, cached: cached) { request in
                calls.withLock { $0.append(request) }
                if row.name == "firstSourceFailed", request == primary.request {
                    return try SourceResult(request: request, outcome: .failure(code: .timeout), expiresAt: nil)
                }
                if request == backup.request { return try backup.result("/media.wav?backup") }
                return try primary.result(row.name == "expired" ? "/expired410" : "/media.wav?primary")
            }
            await player.waitForDownload()
            switch row.name {
            case "cold": #expect(try await player.drain().count == 320000)
            case "urlCacheHit":
                #expect(try await player.render().count == 8192)
                await player.pause()
                #expect(try await player.render().isEmpty)
                await player.resume()
                #expect(try await player.render().count == 8192)
                #expect(http.requests.first?.url.query == "cached")
            case "firstSourceFailed":
                #expect(try await player.render().count == 8192)
                #expect(await player.source == backup.request)
                #expect(http.requests.first?.url.query == "backup")
                #expect(calls.withLock { $0 } == [primary.request, backup.request])
            case "expired":
                #expect(await player.failure == .gone)
                #expect(await player.pcm.frames == 0)
                #expect(http.requests.first?.url.path == "/expired410")
            default: Issue.record("未识别的播放场景")
            }
            let metrics = await player.metrics
            #expect(metrics.sourceRequests == row.sourceRequests && metrics.mediaRequests == row.mediaRequests)
            #expect(calls.withLock { $0.count } == metrics.sourceRequests)
            #expect(http.requests.count == metrics.mediaRequests)
            #expect(await player.intent == primary.intent)
            #expect(await player.intent?.target.track.id?.value == row.target)
            #expect(await player.events.map(\.rawValue) == row.events)
        }
    }

    @Test("C06 回收等待已被切歌替换且忽略取消的生产任务")
    func c06WaitForRetiredProducer() async throws {
        let player = OnlineHTTPFixture().player()
        let source = LateSource()
        let a = try OnlineSong(), b = try OnlineSong("kw_12")
        await player.select(a.intent, primary: a.request) { _ in try await source.resolve(a) }
        try await eventually { await source.has(a) }
        await player.select(b.intent, primary: b.request) { _ in try await source.resolve(b) }
        try await eventually { await source.has(b) }
        #expect(await player.producerCount == 2)
        let cleanup = Task {
            await player.cancelAndWait()
            return await source.returned
        }
        try await eventually { await player.state == .cancelled }
        await source.send(b)
        try await eventually { await player.producerCount == 1 }
        await source.send(a)
        #expect(await cleanup.value == [b.intent.attemptId, a.intent.attemptId])
        #expect(await player.producerCount == 0)
    }

    @Test("快速切歌按逆序回送三次取址，只有最后目标能发媒体请求")
    func rapidSwitch() async throws {
        let row = try #require(ExpectedPlayback.read().first { $0.name == "rapidSwitch" })
        let http = OnlineHTTPFixture()
        let player = http.player()
        let source = LateSource()
        let songs = try ["kw_6", "kw_12", "kw_18"].map { try OnlineSong($0) }
        var trace = [String]()
        for (index, song) in songs.enumerated() {
            let previous = await player.select(song.intent, primary: song.request) { _ in try await source.resolve(song) }
            if index > 0 { #expect(previous?.sourceRequests == 1 && previous?.mediaRequests == 0) }
            try await eventually { await source.has(song) }
            let target = try #require(await player.intent?.target.track.id?.value)
            if index < 2 { trace += await player.events.map { $0.rawValue + ":" + target } }
        }
        await source.send(songs[2])
        await player.waitForDownload()
        #expect(try await player.render().count == 8192)
        let metrics = await player.metrics
        for index in [1, 0] {
            await source.send(songs[index])
            try await eventually { await source.returned.contains(songs[index].intent.attemptId) }
        }
        #expect(await source.returned == songs.reversed().map(\.intent.attemptId))
        let target = try #require(await player.intent?.target.track.id?.value)
        trace += await player.events.map { $0.rawValue + ":" + target }
        #expect(trace == row.events)
        #expect(await player.intent == songs[2].intent)
        #expect(await player.metrics == metrics)
        #expect(metrics.sourceRequests == 1 && metrics.mediaRequests == 1)
        #expect(http.requests.map(\.url.query) == ["id=" + songs[2].intent.attemptId])
    }

    @Test("从等待中的 A 切到 B，取消旧传输，迟到的分块和恢复不能覆盖 B")
    func replaceStream() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let a = try OnlineSong()
        let b = try OnlineSong("kw_12")
        var options = OnlinePlaybackOptions()
        options.headers = ["X-Test": a.intent.attemptId]
        await player.select(a.intent, primary: a.request, options: options) { _ in try a.result("/slow") }
        let old = await player.generation
        try await eventually { await player.bufferedFrames >= 4096 }
        let first = try await player.render(maxFrames: 160000)
        #expect(await player.waiting)
        let skipped = await player.select(b.intent, primary: b.request) { _ in try b.result("/media.wav?B") }
        #expect(skipped?.sourceRequests == 1 && skipped?.mediaRequests == 1)
        #expect(skipped?.skippedBytes == first.count + 44)
        await player.waitForDownload()
        try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(a.intent.attemptId) } }
        #expect(try await player.render().count == 8192)
        let metrics = await player.metrics
        // 模拟取消前已经投递的旧分块。大小足以触发一次高水位恢复。
        await #expect(throws: CancellationError.self) {
            try await player.receiveChunk(Data(count: 32768), at: .now, start: .now, generation: old)
        }
        #expect(metrics.sourceRequests == 1 && metrics.mediaRequests == 1)
        #expect(metrics.waitingCount == 0 && metrics.recoveryCount == 0 && metrics.skippedBytes == 0)
        #expect(metrics.bytesReceived == 320044 && metrics.duplicateBytes == 0)
        #expect(await player.metrics == metrics)
        #expect(await player.intent == b.intent)
        #expect(await player.events == [.selected, .resolved, .ready, .started])
        #expect(await player.pcm.frames == 4096)
        #expect(http.requests.map(\.url.path) == ["/slow", "/media.wav"])
    }

    @Test("过期、脚本换代和不同发行的缓存均不命中，过期取址和错配应答不装载")
    func stale() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        let other = try OnlineSong("kw_12")
        let caches = try [song.result("/missing", expires: 1), other.result("/missing"),
                          OnlineSong(generation: 2).result("/missing")]
        for cache in caches {
            await player.select(song.intent, primary: song.request, cached: cache) { _ in try song.result("/media.wav") }
            await player.waitForDownload()
            #expect(await player.metrics.sourceRequests == 1)
            #expect(await player.events == [.selected, .resolved, .ready])
        }
        for result in [caches[0], caches[1]] {
            await player.select(song.intent, primary: song.request) { _ in result }
            await player.waitForDownload()
            #expect(await player.failure == (result == caches[0] ? .expiredAddress : .invalidSource))
            #expect(await player.metrics.mediaRequests == 0)
        }
        #expect(http.requests.map(\.url.path) == Array(repeating: "/media.wav", count: 3))
    }

    @Test("取消慢流与续传退避，不再发媒体请求")
    func cancel() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        var options = OnlinePlaybackOptions()
        options.headers = ["X-Test": song.intent.attemptId]
        await player.select(song.intent, primary: song.request, options: options) { _ in try song.result("/timeout") }
        try await eventually { OnlineMemoryHTTP.hanging.withLock { $0.contains(song.intent.attemptId) } }
        await player.cancel()
        try await eventually { OnlineMemoryHTTP.stopped.withLock { $0.contains(song.intent.attemptId) } }
        await player.select(song.intent, primary: song.request) { _ in try song.result("/interrupted?eof") }
        try await eventually { await player.metrics.bytesReceived == 8192 }
        await player.cancel()
        try await Task.sleep(for: .milliseconds(100))
        #expect(await player.events == [.selected, .resolved, .cancelled])
        #expect(await player.bufferedFrames == 0)
        #expect(http.requests.map(\.url.path) == ["/timeout", "/interrupted"])
    }

    @Test("取址直接抛出失效或返回取消、失效均立即终止，不切备用源")
    func superseded() async throws {
        let primary = try OnlineSong()
        let backup = try OnlineSong("kw_12", script: "备用")
        let outcomes: [SourceOutcome?] = [nil, .cancelled, .failure(code: .superseded)]
        for fallback in [nil, backup.request] {
            for outcome in outcomes {
                let http = OnlineHTTPFixture()
                let player = http.player()
                await player.select(primary.intent, primary: primary.request, fallback: fallback) { request in
                    if request == backup.request { return try backup.result("/media.wav") }
                    guard let outcome else { throw SourceErrorCode.superseded }
                    return try SourceResult(request: request, outcome: outcome, expiresAt: nil)
                }
                await player.waitForDownload()
                #expect(await player.state == .cancelled)
                #expect(await player.failure == nil)
                #expect(await player.events == [.selected, .cancelled])
                #expect(await player.metrics.sourceRequests == 1)
                #expect(await player.metrics.mediaRequests == 0)
                #expect(http.requests.isEmpty)
            }
        }
    }

    @Test("主源仅因可恢复的取址错误切换一次，保留不可恢复的错误类型")
    func fallbackPolicy() async throws {
        let primary = try OnlineSong()
        let backup = try OnlineSong("kw_12", script: "备用")
        let cases: [(OnlinePlaybackError, Bool)] = [
            (.source(.network), true), (.request(.timeout), true), (.server(503), true),
            (.source(.ssrfBlocked), false), (.source(.invalidResponse), false), (.request(.blocked), false),
            (.expiredAddress, false), (.invalidSource, false),
        ]
        for (error, allowed) in cases {
            let http = OnlineHTTPFixture()
            let player = http.player()
            await player.select(primary.intent, primary: primary.request, fallback: backup.request) { request in
                if request == backup.request { return try backup.result("/media.wav") }
                switch error {
                case .source(let code): throw code
                case .request(let code): throw code
                default: throw error
                }
            }
            await player.waitForDownload()
            #expect(await player.metrics.sourceRequests == (allowed ? 2 : 1))
            #expect(await player.failure == (allowed ? nil : error))
            #expect(http.requests.count == (allowed ? 1 : 0))
        }
    }

    @Test("取消一个等待者立即返回，另一等待者和共享下载继续")
    func independentWaiters() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        let source = LateSource()
        await player.select(song.intent, primary: song.request) { _ in try await source.resolve(song) }
        try await eventually { await source.has(song) }
        let started = OSAllocatedUnfairLock(initialState: 0)
        let returned = OSAllocatedUnfairLock(initialState: [Int]())
        @Sendable func wait(_ player: isolated OnlineStreamPlayer, _ id: Int) async {
            started.withLock { $0 += 1 }
            await player.waitForDownload()
            returned.withLock { $0.append(id) }
        }
        let first = Task { await wait(player, 1) }
        let second = Task { await wait(player, 2) }
        try await eventually { started.withLock { $0 == 2 } }
        first.cancel()
        do { try await eventually { returned.withLock { $0 == [1] } } }
        catch {
            await source.send(song)
            throw error
        }
        #expect(await player.state == .resolving)
        await source.send(song)
        await first.value
        await second.value
        #expect(returned.withLock { $0 } == [1, 2])
        #expect(http.requests.count == 1)
        #expect(try await player.drain() == OnlineMemoryHTTP.wave.dropFirst(44))
    }

    @Test("暂停期间取址完成只保留地址，恢复后才发起媒体 GET")
    func pausedResolution() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        let source = LateSource()
        await player.select(song.intent, primary: song.request) { _ in try await source.resolve(song) }
        try await eventually { await source.has(song) }
        await player.pause()
        await source.send(song)
        try await eventually { await player.source == song.request }
        #expect(await player.paused)
        #expect(await player.metrics.mediaRequests == 0)
        #expect(http.requests.isEmpty)
        await player.resume()
        await player.waitForDownload()
        #expect(http.requests.count == 1)
        #expect(await player.events == [.selected, .paused, .resolved, .resumed, .ready])
    }

    @Test("暂停期间不自动换源或进入失败，恢复后再处理取址错误")
    func pausedFailure() async throws {
        let primary = try OnlineSong()
        let backup = try OnlineSong("kw_12", script: "备用")
        for fallback in [nil, backup.request] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            let source = LateSource()
            await player.select(primary.intent, primary: primary.request, fallback: fallback) { request in
                if request == backup.request { return try backup.result("/media.wav") }
                _ = try await source.resolve(primary)
                throw SourceErrorCode.timeout
            }
            try await eventually { await source.has(primary) }
            await player.pause()
            await source.send(primary)
            try await eventually { await source.returned.count == 1 }
            try await Task.sleep(for: .milliseconds(20))
            #expect(await player.state == .resolving)
            #expect(await player.paused)
            #expect(await player.failure == nil)
            #expect(await player.metrics.sourceRequests == 1)
            #expect(http.requests.isEmpty)
            await player.resume()
            await player.waitForDownload()
            #expect(await player.failure == (fallback == nil ? .source(.timeout) : nil))
            #expect(http.requests.count == (fallback == nil ? 0 : 1))
        }
    }

    @Test("暂停跨过断流退避，不自动续传，恢复后从原偏移继续")
    func pausedRetry() async throws {
        let http = OnlineHTTPFixture()
        let player = http.player()
        let song = try OnlineSong()
        await player.select(song.intent, primary: song.request) { _ in try song.result("/interrupted?eof") }
        try await eventually { await player.metrics.bytesReceived == 8192 }
        await player.pause()
        try await Task.sleep(for: .milliseconds(120))
        #expect(await player.paused)
        #expect(await player.failure == nil)
        #expect(http.requests.map(\.range) == [nil])
        await player.resume()
        await player.waitForDownload()
        #expect(http.requests.map(\.range) == [nil, "bytes=8192-"])
        #expect(try await player.drain() == OnlineMemoryHTTP.wave.dropFirst(44))
    }

    @Test("在途媒体失败延至恢复后上报，暂停期间切歌则丢弃旧失败")
    func pausedMediaFailure() async throws {
        let song = try OnlineSong()
        let next = try OnlineSong("kw_12")
        for replace in [false, true] {
            let http = OnlineHTTPFixture()
            let player = http.player()
            await player.select(song.intent, primary: song.request) { _ in try song.result("/delayed?large") }
            try await eventually { await player.metrics.mediaRequests == 1 }
            await player.pause()
            try await Task.sleep(for: .milliseconds(180))
            #expect(await player.paused)
            #expect(await player.state == .buffering)
            #expect(await player.failure == nil)
            if replace {
                await player.select(next.intent, primary: next.request) { _ in try next.result("/media.wav") }
                await player.waitForDownload()
                #expect(await player.failure == nil)
                #expect(await player.events == [.selected, .resolved, .ready])
            } else {
                await player.resume()
                await player.waitForDownload()
                #expect(await player.failure == .request(.tooLarge))
                #expect(await player.events == [.selected, .resolved, .paused, .resumed, .failed])
            }
        }
    }
}
#endif

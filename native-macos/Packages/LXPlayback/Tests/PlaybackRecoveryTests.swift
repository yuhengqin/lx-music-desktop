import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

enum RecoveryControl: CaseIterable, Sendable { case pause, stop, replace }

@MainActor
@Suite("断流恢复与失败处理")
struct PlaybackRecoveryTests {
    @Test("媒体 HTTP 429 使用有限退避，其他客户端错误仍只尝试一次", arguments: [429, 400, 401, 422])
    func rateLimitedMedia(status: Int) async throws {
        let driver = MachineDriver()
        driver.prepareError = OnlinePlaybackError.http(status)
        let machine = driver.machine()
        try machine.select()
        await machine.settle()
        #expect(machine.snapshot.phase == .failed && machine.snapshot.lastFailure?.reason == .networkFailed)
        #expect(driver.sleeps == (status == 429 ? [.milliseconds(250), .milliseconds(500)] : []))
        #expect(driver.refreshes == (status == 429 ? [false, true, true] : [false]))
        #expect(driver.startCalls.isEmpty)
    }

    @Test("重试锚点只限制进度和预算，允许同位置的新时长生效")
    func correctedDurationAfterRefresh() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        try machine.select()
        await machine.settle()
        let previous = try #require(driver.cursor)
        machine.handleProgress(cursor: previous, positionSeconds: 40, durationSeconds: 120)
        machine.handleFailure(cursor: previous, error: OnlinePlaybackError.interrupted)
        await machine.settle()
        let current = try #require(driver.cursor)
        machine.handleProgress(cursor: current, positionSeconds: 40, durationSeconds: 135)
        #expect(machine.snapshot.durationSeconds == 135 && machine.snapshot.retryCount == 1)
        machine.handleProgress(cursor: current, positionSeconds: 38, durationSeconds: 90)
        machine.handleProgress(cursor: previous, positionSeconds: 45, durationSeconds: 200)
        #expect(machine.snapshot.positionSeconds == 40 && machine.snapshot.durationSeconds == 90)
        #expect(machine.snapshot.retryCount == 1)
        machine.handleProgress(cursor: current, positionSeconds: 29, durationSeconds: 30)
        #expect(machine.snapshot.durationSeconds == 30 && machine.snapshot.positionSeconds == 30)
        #expect(machine.snapshot.retryCount == 1)
        machine.handleProgress(cursor: current, positionSeconds: 41, durationSeconds: 90)
        #expect(machine.snapshot.positionSeconds == 41 && machine.snapshot.retryCount == 0)
    }

    @Test("撤销断流等待时同步停止，停止事件后不得追加恢复")
    func stopInsideCancellation() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { [weak machine] _ in
            try await withTaskCancellationHandler {
                try await pending.pause()
            } onCancel: { [weak machine] in
                MainActor.assumeIsolated { machine?.stop() }
            }
        }
        machine.handleBufferingStarted(cursor: cursor)
        await pending.entered.wait()
        let timer = try #require(machine.work)
        machine.handlePlaybackResumed(cursor: cursor)
        pending.resume.send()
        await timer.value
        #expect(machine.snapshot == PlaybackMachineSnapshot())
        #expect(machine.phases(for: intent).suffix(2) == [.buffering, .stopped])
        #expect(machine.work == nil && driver.starts == [intent])
    }

    @Test("断流期间回退再前进仍未超过基准时保持等待，主动定位更新基准")
    func bufferingAnchor() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { _ in try await pending.pause() }
        machine.handleProgress(cursor: cursor, positionSeconds: 60, durationSeconds: 120)
        machine.handleBufferingStarted(cursor: cursor)
        await pending.entered.wait()
        let timer = try #require(machine.work)
        for position in [40.0, 50, 60] {
            machine.handleProgress(cursor: cursor, positionSeconds: position, durationSeconds: 120)
            #expect(machine.snapshot.isBuffering && !timer.isCancelled)
        }
        try await machine.seek(to: 20)
        let current = try #require(driver.cursor)
        machine.handleProgress(cursor: current, positionSeconds: 20, durationSeconds: 120)
        #expect(machine.snapshot.isBuffering)
        machine.handleProgress(cursor: current, positionSeconds: 21, durationSeconds: 120)
        pending.resume.send()
        await timer.value
        #expect(timer.isCancelled && machine.snapshot.phase == .resumed)
        #expect(driver.requests.count == 1 && machine.snapshot.positionSeconds == 21)
    }

    @Test("连续故障共用预算，刷新后仅真实播放前进才允许重新计数", arguments: [true, false])
    func retryProgress(advance: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        machine.handleProgress(cursor: try #require(driver.cursor), positionSeconds: 60, durationSeconds: 120)
        for index in 0..<3 {
            let old = try #require(driver.cursor)
            machine.handleFailure(cursor: old, error: OnlinePlaybackError.interrupted)
            await machine.settle()
            if !advance && index == 2 { break }
            let current = try #require(driver.cursor)
            #expect(old != current)
            machine.handleEnded(cursor: old)
            #expect(machine.snapshot.phase == .resumed)
            let restored = machine.snapshot.positionSeconds
            machine.handleProgress(cursor: current, positionSeconds: restored, durationSeconds: 120)
            #expect(machine.snapshot.retryCount == (advance ? 1 : index + 1))
            if advance {
                machine.handleProgress(cursor: current, positionSeconds: restored + 1, durationSeconds: 120)
                #expect(machine.snapshot.retryCount == 0)
            } else {
                try await machine.seek(to: 90)
                machine.handleProgress(cursor: try #require(driver.cursor), positionSeconds: 90, durationSeconds: 120)
                #expect(machine.snapshot.retryCount == index + 1)
            }
        }
        #expect(machine.phases(for: intent).filter { $0 == .started }.count == 1)
        #expect(machine.snapshot.phase == (advance ? .resumed : .failed))
        #expect(driver.refreshes.count == (advance ? 4 : 3))
        if advance { #expect(driver.seeks == [60, 61, 62]) }
    }

    @Test("新媒体时长缩短，恢复定位成功前不发布新时长，失败保留原进度对", arguments: [true, false])
    func restoreAtomically(fail: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        machine.handleProgress(cursor: cursor, positionSeconds: 60, durationSeconds: 120)
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.duration = 55
        driver.beforeSeek = {
            try await pending.pause()
            if fail { throw LocalAudioError.invalidSeek }
        }
        machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.interrupted)
        await pending.entered.wait()
        #expect(machine.snapshot.durationSeconds == 120 && machine.snapshot.positionSeconds == 60)
        pending.resume.send()
        await machine.settle()
        #expect(machine.snapshot.durationSeconds == (fail ? 120 : 55))
        #expect(machine.snapshot.positionSeconds == (fail ? 60 : 55.0.nextDown))
        #expect(machine.snapshot.phase == (fail ? .failed : .resumed))
    }

    @Test("异步设备绑定期间墙钟到期或回拨后单调时间耗尽均禁止实际起播", arguments: [true, false])
    func expiryDuringBinding(rollback: Bool) async throws {
        let clock = MachineClock()
        let driver = MachineDriver()
        let machine = driver.machine(clock: clock, policy: .init(maxRetries: 0))
        driver.expiry = 1_001
        let pending = driver.hold(.binding)
        let intent = try machine.select()
        await pending.entered.wait()
        clock.set(ms: rollback ? 800 : 1_001, ns: rollback ? 2_000_000 : 1_000)
        pending.resume.send()
        await machine.settle()
        #expect(driver.startCalls == [intent] && driver.starts.isEmpty)
        #expect(machine.snapshot.lastFailure?.reason == .sourceResolveFailed)
        #expect(!machine.phases(for: intent).contains(.started))
    }

    @Test("暂停期间收到取消、替换和永久错误，保留各自终态且不建议跳歌")
    func pausedFailures() async throws {
        let errors: [(any Error, PlaybackEvent.Phase, PlaybackFailureReason?)] = [
            (CancellationError(), .cancelled, nil), (SourceErrorCode.superseded, .superseded, nil),
            (AudioDeviceError.disconnected, .failed, .deviceUnavailable),
            (AudioDeviceError.invalidFormat, .failed, .deviceBindFailed),
            (LocalAudioError.truncated, .failed, .decodeFailed),
        ]
        for (error, phase, reason) in errors {
            let driver = MachineDriver()
            let machine = driver.machine()
            let pending = driver.hold(.buffering)
            driver.prepareError = error
            let target = try error is LocalAudioError ? localRelease("/合成/损坏.wav") : release("A")
            driver.loader = { _ in
                LocalTrackSnapshot(title: "样本", singer: "", album: "", durationSeconds: 10,
                                   interval: "00:10", cover: nil, lyrics: nil)
            }
            let intent = try machine.play(target: target, outputDevice: "usb", queueVersion: 1)
            await pending.entered.wait()
            machine.pause()
            pending.resume.send()
            await machine.settle()
            machine.resume()
            await machine.settle()
            #expect(machine.phases(for: intent).last == phase && machine.snapshot.phase == phase)
            #expect(machine.snapshot.activeIntent == nil && !machine.snapshot.isAutoSkipRecommended)
            #expect(machine.snapshot.lastFailure?.reason == reason)
            #expect(driver.sleeps.isEmpty && driver.startCalls.isEmpty && driver.prepared == [intent])
        }
    }

    @Test("原连接恢复和有效进度均撤销超时，重复缓冲不延长等待", arguments: [true, false])
    func recoveredConnection(progress: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { _ in try await pending.pause() }
        machine.handleBufferingStarted(cursor: cursor)
        await pending.entered.wait()
        let timer = try #require(machine.work)
        machine.handleBufferingStarted(cursor: cursor)
        if progress {
            machine.handleProgress(cursor: cursor, positionSeconds: 1, durationSeconds: 120)
        } else {
            machine.handlePlaybackResumed(cursor: cursor)
        }
        pending.resume.send()
        await timer.value
        #expect(timer.isCancelled)
        #expect(driver.sleeps == [.seconds(10)])
        #expect(driver.requests == [intent] && driver.startCalls == [intent])
        #expect(driver.seeks.isEmpty)
        #expect(machine.snapshot.phase == .resumed)
        #expect(machine.snapshot.retryCount == 0)
    }

    @Test("断流超时后刷新地址，从最新位置恢复，不重复记录首次起播", arguments: [55.0, 120.0])
    func recoveredMedia(duration: Double) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        machine.handleProgress(cursor: try #require(driver.cursor), positionSeconds: 47, durationSeconds: 120)
        try await machine.seek(to: 60)
        let cursor = try #require(driver.cursor)
        driver.duration = duration
        machine.handleBufferingStarted(cursor: cursor)
        await machine.settle()
        let position = min(60, duration.nextDown)
        #expect(driver.seeks == [60, position])
        #expect(driver.sleeps == [.seconds(10), .milliseconds(250)])
        #expect(driver.refreshes == [false, true])
        #expect(driver.starts == [intent, intent])
        #expect(machine.snapshot.positionSeconds == position)
        #expect(machine.snapshot.durationSeconds == duration)
        #expect(machine.snapshot.retryCount == 1)
        #expect(!machine.snapshot.isBuffering && machine.snapshot.lastFailure == nil)
        #expect(machine.phases(for: intent).filter { $0 == .started }.count == 1)
        #expect(machine.snapshot.phase == .resumed)
    }

    @Test("断流与刷新超时共用两次预算，跳歌只给建议，下一次点播清除失败", arguments: [true, false])
    func retryLimit(autoSkip: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(autoSkipOnError: autoSkip, sleep: { _ in }))
        var recommendations: [Bool] = []
        machine.onEvent = { [weak machine] event in
            if event.phase == .failed, let machine { recommendations.append(machine.snapshot.isAutoSkipRecommended) }
        }
        let intent = try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        driver.resolveError = SourceErrorCode.timeout
        machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.interrupted)
        await machine.settle()
        machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.interrupted)
        #expect(machine.snapshot.phase == .failed)
        #expect(machine.snapshot.retryCount == 2)
        #expect(machine.snapshot.lastFailure?.reason == .networkFailed)
        #expect(machine.snapshot.activeIntent == nil)
        #expect(!machine.snapshot.isBuffering)
        #expect(recommendations == [autoSkip])
        #expect(driver.refreshes == [false, true, true])
        #expect(driver.starts == [intent])
        driver.resolveError = nil
        let next = try machine.select("B")
        await machine.settle()
        machine.handleFailure(cursor: cursor, error: AudioDeviceError.disconnected)
        #expect(machine.snapshot.phase == .started && machine.snapshot.activeIntent == next)
        #expect(machine.snapshot.retryCount == 0 && machine.snapshot.lastFailure == nil)
        #expect(!machine.snapshot.isAutoSkipRecommended)
    }

    @Test("退避钩子抛错不再次退避，用户暂停撤销尚未消费的跳歌建议")
    func backoffError() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        driver.resolveError = SourceErrorCode.network
        driver.sleep = { _ in throw URLError(.timedOut) }
        try machine.select()
        await machine.settle()
        #expect(driver.sleeps == [.milliseconds(250)])
        #expect(driver.refreshes == [false])
        #expect(machine.snapshot.phase == .failed && machine.snapshot.isAutoSkipRecommended)
        machine.pause()
        #expect(!machine.snapshot.isAutoSkipRecommended)
        #expect(machine.snapshot.lastFailure?.reason == .networkFailed)
    }

    @Test("瞬时缓冲错误按配置退避，连续过期不送进驱动", arguments: [true, false])
    func boundedFailures(expired: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        if expired { driver.expiry = 1_000 }
        else { driver.prepareError = PlaybackEngineError(reason: .networkFailed, message: "缓冲中断", isTransient: true) }
        try machine.select()
        await machine.settle()
        #expect(driver.sleeps == [.milliseconds(250), .milliseconds(500)])
        #expect(driver.refreshes == [false, true, true])
        #expect(driver.prepared.count == (expired ? 0 : 3))
        #expect(driver.startCalls.isEmpty)
        #expect(machine.snapshot.lastFailure?.reason == (expired ? .sourceResolveFailed : .networkFailed))
        #expect(machine.snapshot.isAutoSkipRecommended)
    }

    @Test("缓冲完成或暂停待播期间地址到期，按单调时间刷新后才起播", arguments: [true, false])
    func expiryAtReadiness(paused: Bool) async throws {
        let clock = MachineClock()
        let driver = MachineDriver()
        let machine = driver.machine(clock: clock)
        driver.expiry = 1_001
        let pending = driver.hold(.buffering)
        let intent = try machine.select()
        await pending.entered.wait()
        if paused {
            machine.pause()
            pending.resume.send()
            await machine.settle()
        }
        driver.expiry = nil
        clock.set(ms: 800, ns: 2_000_000)
        if paused { machine.resume() }
        else { pending.resume.send() }
        await machine.settle()
        #expect(driver.refreshes == [false, true])
        #expect(driver.prepared == [intent, intent])
        #expect(driver.startCalls == [intent])
        #expect(machine.snapshot.phase == .started)
    }

    @Test("暂停、停止或换曲立即取消退避以及已经发出的刷新请求",
          arguments: RecoveryControl.allCases, [true, false])
    func cancelRecovery(action: RecoveryControl, refreshing: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        let pending: Gate
        if refreshing {
            driver.resolveError = SourceErrorCode.timeout
            pending = driver.hold(.fetchingURL)
        } else {
            pending = Gate(.buffering, respondsToCancellation: false)
            driver.sleep = { _ in try await pending.pause() }
        }
        machine.handleFailure(cursor: cursor, error: URLError(.networkConnectionLost))
        await pending.entered.wait()
        let retry = try #require(machine.work)
        driver.resolveError = nil
        var expectedStarts = [intent]
        switch action {
        case .pause: machine.pause()
        case .stop: machine.stop()
        case .replace: expectedStarts.append(try machine.select("B"))
        }
        #expect(retry.isCancelled)
        await machine.settle()
        let before = machine.snapshot
        let events = machine.events
        pending.resume.send()
        await retry.value
        machine.handleFailure(cursor: cursor, error: SourceErrorCode.timeout)
        machine.handlePlaybackResumed(cursor: cursor)
        #expect(machine.events == events)
        #expect(machine.snapshot == before)
        #expect(!before.isAutoSkipRecommended && before.lastFailure == nil)
        #expect(driver.starts == expectedStarts)
        #expect(driver.refreshes.filter { $0 }.count == (refreshing ? 1 : 0))
        switch action {
        case .pause:
            #expect(before.phase == .paused)
            machine.resume()
            await machine.settle()
            #expect(driver.starts == [intent, intent])
            #expect(machine.snapshot.phase == .resumed)
        case .stop: #expect(before.phase == .stopped)
        case .replace: #expect(before.activeIntent == expectedStarts.last)
        }
    }

    @Test("设备失败、永久错误及主动取消不重试")
    func permanentFailures() async throws {
        let cases: [(any Error, PlaybackFailureReason)] = [
            (AudioDeviceError.disconnected, .deviceUnavailable),
            (AudioDeviceError.invalidFormat, .deviceBindFailed),
            (PlaybackEngineError(reason: .deviceBindFailed, message: "绑定失败", isTransient: true), .deviceBindFailed),
            (PlaybackEngineError(reason: .networkFailed, message: "永久拒绝"), .networkFailed),
            (OnlinePlaybackError.server(501), .networkFailed),
            (OnlinePlaybackError.invalidWAV, .decodeFailed),
            (OnlinePlaybackError.missing, .sourceResolveFailed),
            (PlaybackEngineError(reason: .cancelled, message: "取消", isTransient: true), .cancelled),
        ]
        for (error, reason) in cases {
            let driver = MachineDriver()
            let machine = driver.machine()
            driver.startError = error
            try machine.select()
            await machine.settle()
            #expect(machine.snapshot.retryCount == 0 && driver.sleeps.isEmpty)
            #expect(driver.refreshes == [false])
            #expect(driver.starts.isEmpty)
            if reason == .cancelled {
                #expect(machine.snapshot.phase == .cancelled)
                #expect(machine.snapshot.lastFailure == nil && !machine.snapshot.isAutoSkipRecommended)
            } else {
                #expect(machine.snapshot.phase == .failed)
                #expect(machine.snapshot.lastFailure?.reason == reason)
                #expect(machine.snapshot.isAutoSkipRecommended)
            }
        }
    }

    @Test("输出漂移不退回其他设备，重试上限为零时瞬时错误直接失败", arguments: [true, false])
    func noRefresh(routeChanged: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(maxRetries: 0, baseDelay: .zero, autoSkipOnError: false))
        let pending = driver.hold(.buffering)
        if !routeChanged { driver.prepareError = OnlinePlaybackError.interrupted }
        try machine.select()
        await pending.entered.wait()
        if routeChanged { driver.outputDevice = "default" }
        pending.resume.send()
        await machine.settle()
        #expect(driver.startCalls.isEmpty)
        #expect(machine.snapshot.lastFailure?.reason == (routeChanged ? .deviceBindFailed : .networkFailed))
        #expect(!machine.snapshot.isAutoSkipRecommended && machine.snapshot.retryCount == 0)
    }
}

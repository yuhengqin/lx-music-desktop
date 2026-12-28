import LXAudio
import LXDomain
import LXPlayback
import Testing

enum AddressTiming: CaseIterable, Sendable {
    case exact, clockRollback, clockForward, justBefore, noDeadline
}

@MainActor
@Suite("资源有效期和异常")
struct HandoffExpiryTests {
    @Test("起播已提交但异步 IO 确认时到期，撤销媒体且不发布 started")
    func expiryDuringStart() async throws {
        let f = try Fixture()
        let pending = Gate(.binding, respondsToCancellation: false)
        f.driver.startPending = pending
        f.driver.expiry = f.driver.unixMs + 50
        let intent = try f.player.play(f.a)
        await pending.entered.wait()
        let id = try #require(f.driver.starts.first)
        f.driver.unixMs += 50
        pending.resume.send()
        await f.player.waitForPreparation()
        #expect(f.driver.cancellations == [id])
        #expect(f.driver.live.isEmpty)
        #expect(f.player.cursor == nil)
        #expect(!f.phases(intent).contains(.started))
        #expect(f.phases(intent).last == .failed)
        #expect(f.player.current?.state == .expired)
        #expect(f.player.current?.failure?.reason == .sourceResolveFailed)
    }

    @Test("绑定返回后按单调时间与 Unix 时间复核有效期", arguments: AddressTiming.allCases, [true, false])
    func bindingExpiry(timing: AddressTiming, natural: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let deadline = timing == .noDeadline ? nil : f.driver.unixMs + 100
        f.driver.expiry = deadline
        _ = try await f.preload(.ready, token: token)
        #expect(f.player.preload?.expiresAt == deadline)
        let gate = f.driver.hold(.binding)
        let selection = try natural ? f.player.naturalEnd(token) : f.player.play(f.b)
        let intent = try #require(selection)
        await gate.entered.wait()
        #expect(f.player.current?.expiresAt == deadline)
        #expect(f.driver.startCalls.count == 1)
        switch timing {
        case .clockForward: f.driver.unixMs += 100
        case .justBefore: f.driver.monotonicNs += 99_999_999
        case .clockRollback:
            f.driver.unixMs -= 500
            f.driver.monotonicNs += 100_000_000
        case .exact, .noDeadline: f.driver.monotonicNs += 100_000_000
        }
        gate.resume.send()
        await f.player.waitForPreparation()
        let valid = timing == .justBefore || timing == .noDeadline
        #expect(f.driver.startCalls.count == (valid ? 2 : 1))
        #expect(f.driver.live.count == (valid ? 1 : 0))
        #expect(f.player.current?.state == (valid ? .playing : .expired))
        #expect(f.phases(intent) == [.selected, .mediaReady, valid ? .started : .failed])
        #expect(f.player.events.last?.monotonicNs == f.driver.monotonicNs)
        if !valid {
            #expect(f.player.events.last?.failure?.reason == .sourceResolveFailed)
            #expect(f.player.cursor == nil)
        }
        #expect(f.driver.requests.count == 2)
    }

    @Test("驱动复核路由时到期，进入起播方法也不能播放", arguments: [UInt64(0), 1])
    func expiryAtStart(offset: UInt64) async throws {
        let f = try Fixture()
        let deadline = f.driver.unixMs + 50
        f.driver.expiry = deadline
        f.driver.onRouteChecked = { [weak driver = f.driver] in driver?.unixMs = deadline + offset }
        let intent = try f.player.play(f.a)
        await f.player.waitForPreparation()
        let id = try #require(f.driver.requests.first?.requestId)
        #expect(f.driver.startCalls == [id])
        #expect(f.driver.starts.isEmpty)
        #expect(f.driver.cancellations == [id])
        #expect(f.driver.live.isEmpty)
        #expect(f.player.cursor == nil)
        #expect(f.player.current?.state == .expired)
        #expect(f.player.current?.failure?.reason == .sourceResolveFailed)
        #expect(!f.phases(intent).contains(.started))
        #expect(f.phases(intent).last == .failed)
    }

    @Test("就绪后过期再回拖，是否先读取预载状态不影响重试", arguments: [true, false])
    func expiredBeforeSeek(readSnapshot: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        f.driver.expiry = f.driver.unixMs + 50
        _ = try await f.preload(.ready, token: token)
        let id = try #require(f.driver.requests.last?.requestId)
        f.driver.unixMs += 50
        if readSnapshot { #expect(f.player.preloadState == .expired) }
        let moved = try #require(f.player.seek(token, to: 60, duration: 100))
        try f.player.progress(moved, position: 96, duration: 100)
        await f.player.waitForPreparation()
        #expect(f.player.preloadState == .expired)
        #expect(f.player.preload?.request.requestId == id)
        #expect(f.driver.cancellations == [id])
        #expect(f.driver.requests.map(\.target) == [f.a, f.b])
    }

    @Test("已缓冲或正在缓冲的地址在接管前过期，正式请求重新准备", arguments: [HandoffState.buffering, .ready], [true, false])
    func expiredStandby(stage: HandoffState, manual: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        f.driver.expiry = f.driver.unixMs + 5
        let gate = try await f.preload(stage, token: token)
        let old = try #require(f.player.preload)
        f.driver.monotonicNs += 5_000_000
        if !manual { #expect(f.player.preloadState == .expired) }
        let selection = try manual ? f.player.play(f.b) : f.player.naturalEnd(token)
        let intent = try #require(selection)
        #expect(intent.preloadId == nil)
        #expect(f.driver.cancellations.contains(old.request.requestId))
        gate?.resume.send()
        await f.player.waitForPreparation()
        if let gate { #expect(gate.cancelled) }
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, f.b])
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
        #expect(!f.driver.startCalls.contains(old.request.requestId))
    }

    @Test("正式取址、缓冲或绑定期间过期均不允许起播", arguments: Stage.allCases)
    func expiryDuringWork(stage: Stage) async throws {
        let f = try Fixture()
        f.driver.expiry = f.driver.unixMs + 50
        let gate = f.driver.hold(stage)
        let intent = try f.player.play(f.a)
        await gate.entered.wait()
        f.driver.unixMs += 50
        gate.resume.send()
        await f.player.waitForPreparation()
        #expect(f.player.current?.state == .expired)
        #expect(f.driver.buffered.count == (stage == .fetchingURL ? 0 : 1))
        #expect(f.driver.bindings.count == (stage == .binding ? 1 : 0))
        #expect(f.driver.startCalls.isEmpty)
        #expect(f.phases(intent).last == .failed)
        #expect(f.driver.live.isEmpty)
    }

    @Test("同一发行的取址响应仅一项身份不符也不得送入缓冲", arguments: ResponseMismatch.allCases)
    func wrongResponse(mismatch: ResponseMismatch) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        f.driver.wrongResponse = mismatch
        try f.player.progress(token, position: 96, duration: 100)
        await f.player.waitForPreparation()
        #expect(f.player.preloadState == .failed)
        #expect(f.player.preload?.failure?.reason == .sourceResolveFailed)
        #expect(f.driver.buffered.map(\.target) == [f.a])
        #expect(f.player.current?.state == .playing)
        #expect(f.player.events.last?.phase == .started)
        f.driver.wrongResponse = nil
        try f.player.naturalEnd(token)
        await f.player.waitForPreparation()
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, f.b])
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
    }

    @Test("取址失败、取消和换代各自产生一次终止事件",
          arguments: [SourceOutcome.cancelled, .failure(code: .superseded), .failure(code: .timeout)])
    func sourceFailure(outcome: SourceOutcome) async throws {
        let f = try Fixture()
        f.driver.outcome = outcome
        let intent = try f.player.play(f.a)
        await f.player.waitForPreparation()
        let phase: PlaybackEvent.Phase = switch outcome {
        case .cancelled: .cancelled
        case .failure(.superseded): .superseded
        default: .failed
        }
        #expect(f.phases(intent) == [.selected, .resolving, phase])
        #expect(f.player.events.last?.failure?.reason == (phase == .failed ? .sourceResolveFailed : nil))
        f.player.stop()
        #expect(f.phases(intent).count == 3)
        #expect(f.driver.buffered.isEmpty)
        #expect(f.driver.startCalls.isEmpty)
        #expect(f.driver.live.isEmpty)
    }

    @Test("设备不可用或起播失败不回退、不记为起播", arguments: [true, false])
    func deviceFailure(binding: Bool) async throws {
        let f = try Fixture()
        if binding { f.driver.bindError = .disconnected }
        else { f.driver.startError = .routeChanged }
        let intent = try f.player.play(f.a)
        await f.player.waitForPreparation()
        #expect(f.player.current?.state == .failed)
        #expect(f.phases(intent) == [.selected, .resolving, .resolved, .buffering, .mediaReady, .failed])
        #expect(f.player.events.last?.failure?.reason == (binding ? .deviceUnavailable : .deviceBindFailed))
        #expect(f.driver.bindings == [1])
        #expect(f.driver.startCalls.count == (binding ? 0 : 1))
        #expect(f.driver.starts.isEmpty)
        #expect(f.driver.live.isEmpty)
    }
}

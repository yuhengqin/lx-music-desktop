import LXAudio
import LXDomain
import LXPlayback
import Testing

enum Invalidation: CaseIterable, Sendable {
    case insert, source, output
}

enum DuringBinding: CaseIterable, Sendable {
    case queue, source, selection, output, generation, stop
}

enum ReentryPoint: CaseIterable, Sendable {
    case cancel, routeChecked, started
}

@MainActor
@Suite("交接代次与资源回收")
struct HandoffRaceTests {
    @Test("插播、音源换代和设备切换立即释放预载", arguments: Invalidation.allCases,
          [HandoffState.fetchingURL, .buffering, .ready])
    func invalidate(change: Invalidation, stage: HandoffState) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let gate = try await f.preload(stage, token: token)
        let old = try #require(f.player.preload)
        let target: ReleaseIdentity
        switch change {
        case .insert:
            target = try release("X")
            try f.player.updateQueue(version: 2, next: target, attemptId: token.attemptId)
            #expect(throws: SourceErrorCode.superseded) {
                try f.player.updateQueue(version: 1, next: f.b, attemptId: token.attemptId)
            }
        case .source:
            target = f.b
            try f.player.updateSource(session(2))
            #expect(throws: SourceErrorCode.superseded) { try f.player.updateSource(session(1)) }
        case .output:
            target = f.b
            f.driver.outputDevice = "headphones"
            f.driver.switchGeneration += 1
            f.player.outputDeviceChanged()
        }
        #expect(f.player.preloadState == .idle)
        #expect(f.driver.cancellations == [old.request.requestId])
        #expect(f.player.current?.state == .playing)
        let intent = try #require(try f.player.naturalEnd(token))
        gate?.resume.send()
        await f.player.waitForPreparation()
        if let gate { #expect(gate.cancelled) }
        #expect(intent.preloadId == nil)
        #expect(intent.outputDevice == f.driver.outputDevice)
        #expect(intent.queueVersion == (change == .insert ? 2 : 1))
        #expect(f.player.current?.sourceGeneration == (change == .source ? 2 : 1))
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, target])
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
        #expect(!f.driver.startCalls.contains(old.request.requestId))
        #expect(f.driver.live.count == 1)
    }

    @Test("相同版本替换下一首也须作废旧候选，清空后不能被迟到的结束恢复")
    func candidateChange() async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(.ready, token: token)
        try f.player.updateQueue(version: 1, next: f.c, attemptId: token.attemptId)
        #expect(f.player.preloadState == .idle)
        try f.player.progress(token, position: 97, duration: 100)
        await f.player.waitForPreparation()
        #expect(f.player.preload?.intent.target == f.c)
        try f.player.updateQueue(version: 2, next: nil, attemptId: token.attemptId)
        #expect(try f.player.naturalEnd(token) == nil)
        #expect(try f.player.naturalEnd(token) == nil)
        #expect(f.driver.starts.count == 1)
        #expect(f.driver.live.isEmpty)
    }

    @Test("同版本下旧播放尝试的迟到候选不能替换当前预载")
    func staleCandidate() async throws {
        let f = try Fixture()
        try f.player.updateQueue(version: 1, next: f.a, attemptId: nil)
        let a = try await f.playing()
        #expect(f.player.current?.intent.queueVersion == 1)
        let c = try f.player.play(f.c)
        await f.player.waitForPreparation()
        let token = try #require(f.player.cursor)
        #expect(c.queueVersion == 1)
        let d = try release("D")
        try f.player.updateQueue(version: 1, next: d, attemptId: c.attemptId)
        try f.player.progress(token, position: 96, duration: 100)
        await f.player.waitForPreparation()
        let ready = try #require(f.player.preload)
        #expect(ready.state == .ready)
        #expect(ready.intent.target == d)
        for owner in [a.attemptId, nil] {
            #expect(throws: SourceErrorCode.superseded) {
                try f.player.updateQueue(version: 1, next: f.b, attemptId: owner)
            }
            #expect(f.player.preload?.intent == ready.intent)
        }
        #expect(try f.player.naturalEnd(token) == ready.intent)
        await f.player.waitForPreparation()
        #expect(f.driver.requests.map(\.target) == [f.a, f.c, d])
        #expect(f.driver.starts.last == ready.request.requestId)
    }

    @Test("同步回调内停止或切歌，旧交接不能覆盖新选择", arguments: ReentryPoint.allCases, [true, false])
    func reentry(point: ReentryPoint, stop: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(.ready, token: token)
        let a = try #require(f.driver.starts.first)
        let b = try #require(f.player.preload?.request.requestId)
        let callback = {
            f.driver.onCancel = nil
            f.driver.onRouteChecked = nil
            f.driver.onStarted = nil
            if stop {
                f.player.stop()
            } else {
                do { try f.player.play(f.c) }
                catch { Issue.record(error) }
            }
        }
        switch point {
        case .cancel: f.driver.onCancel = callback
        case .routeChecked: f.driver.onRouteChecked = callback
        case .started: f.driver.onStarted = callback
        }
        let old = try f.player.play(f.b)
        await f.player.waitForPreparation()
        // 起播中重入创建的 C 不属于第一次等待时的任务快照。
        await f.player.waitForPreparation()
        #expect(f.phases(old).last == (stop ? .cancelled : .superseded))
        #expect(f.player.events.filter { $0.phase == .started }.map(\.intent.target) == (stop ? [f.a] : [f.a, f.c]))
        #expect(f.player.preloadState == .idle)
        #expect(f.driver.cancellations == [a, b])
        var starts = point == .started ? [a, b] : [a]
        if stop {
            #expect(f.player.current == nil)
            #expect(f.player.cursor == nil)
            #expect(f.driver.live.isEmpty)
        } else {
            let current = try #require(f.player.current)
            #expect(current.intent.target == f.c)
            #expect(current.state == .playing)
            #expect(f.player.cursor?.attemptId == current.intent.attemptId)
            #expect(f.driver.live == [current.request.requestId])
            starts.append(current.request.requestId)
        }
        #expect(f.driver.starts == starts)
    }

    @Test("连切后逆序放行取址、缓冲和绑定，只允许最后一次起播", arguments: Stage.allCases)
    func rapidSwitch(stage: Stage) async throws {
        let f = try Fixture()
        let a = f.driver.hold(stage)
        let first = try f.player.play(f.a)
        await a.entered.wait()
        let b = f.driver.hold(stage)
        let second = try f.player.play(f.b)
        await b.entered.wait()
        let c = f.driver.hold(.binding)
        let last = try f.player.play(f.c)
        await c.entered.wait()
        c.resume.send()
        await c.exited.wait()
        b.resume.send()
        await b.exited.wait()
        a.resume.send()
        await f.player.waitForPreparation()
        #expect(a.cancelled && b.cancelled)
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, f.c])
        #expect(f.driver.startCalls == [f.driver.requests[2].requestId])
        #expect(f.driver.starts == f.driver.startCalls)
        #expect(f.player.current?.intent == last)
        #expect(f.phases(first).last == .superseded)
        #expect(f.phases(second).last == .superseded)
        #expect(f.phases(last) == [.selected, .resolving, .resolved, .buffering, .mediaReady, .started])
        #expect(f.driver.live.count == 1)
    }

    @Test("同一发行再次点播不能被旧请求覆盖")
    func sameRelease() async throws {
        let f = try Fixture()
        let gate = f.driver.hold(.fetchingURL)
        let old = try f.player.play(f.a)
        await gate.entered.wait()
        try f.player.play(f.b)
        let current = try f.player.play(f.a)
        gate.resume.send()
        await f.player.waitForPreparation()
        #expect(current.attemptId != old.attemptId)
        #expect(f.driver.requests.map(\.target) == [f.a, f.a])
        #expect(f.driver.buffered == [f.driver.requests[1]])
        #expect(f.driver.starts == [f.driver.requests[1].requestId])
    }

    @Test("自然结束后立即点播，旧交接不能开始设备绑定")
    func manualWinsBeforeBinding() async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(.ready, token: token)
        let automatic = try #require(try f.player.naturalEnd(token))
        let manual = try f.player.play(f.c)
        await f.player.waitForPreparation()
        #expect(f.phases(automatic) == [.selected, .mediaReady, .superseded])
        #expect(f.player.current?.intent == manual)
        #expect(f.driver.bindings.count == 2)
        #expect(f.driver.requests.map(\.target) == [f.a, f.b, f.c])
        #expect(f.driver.starts == [f.driver.requests[0].requestId, f.driver.requests[2].requestId])
    }

    @Test("手动接管在途任务后再次切歌或切源", arguments: [HandoffState.fetchingURL, .buffering], [true, false])
    func invalidateTransferred(stage: HandoffState, source: Bool) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        let pending = try await f.preload(stage, token: token)
        let gate = try #require(pending)
        let old = try f.player.play(f.b)
        if source {
            try f.player.updateSource(session(2))
            gate.resume.send()
            await f.player.waitForPreparation()
            #expect(gate.cancelled)
            #expect(f.phases(old).last == .superseded)
            #expect(f.driver.bindings == [1])
            #expect(f.driver.startCalls == [f.driver.requests[0].requestId])
            #expect(f.driver.starts == f.driver.startCalls)
            #expect(f.driver.live.isEmpty)
        }
        let last = try f.player.play(source ? f.b : f.c)
        if !source { gate.resume.send() }
        await f.player.waitForPreparation()
        #expect(gate.cancelled)
        #expect(f.phases(old).last == .superseded)
        #expect(f.player.current?.intent == last)
        #expect(f.player.current?.sourceGeneration == (source ? 2 : 1))
        #expect(f.driver.starts.count == 2)
        #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
    }

    @Test("设备回执返回后复核播放、队列、音源与输出代次", arguments: DuringBinding.allCases)
    func bindRace(change: DuringBinding) async throws {
        let f = try Fixture()
        let token = try await f.playing()
        _ = try await f.preload(.ready, token: token)
        let gate = f.driver.hold(.binding)
        let intent = try #require(try f.player.naturalEnd(token))
        await gate.entered.wait()
        #expect(f.player.current?.state == .binding)
        switch change {
        case .queue: try f.player.updateQueue(version: 2, next: f.c, attemptId: intent.attemptId)
        case .source: try f.player.updateSource(session(2))
        case .selection: try f.player.play(f.c)
        case .output: f.driver.outputDevice = "another"
        case .generation: f.driver.switchGeneration += 1
        case .stop: f.player.stop()
        }
        gate.resume.send()
        await f.player.waitForPreparation()
        #expect(!f.driver.startCalls.contains(f.driver.requests[1].requestId))
        #expect(f.phases(intent) == [.selected, .mediaReady, change == .stop ? .cancelled : .superseded])
        #expect(f.driver.bindings.count == (change == .selection ? 3 : 2))
        #expect(f.driver.starts.count == (change == .selection ? 2 : 1))
        if change == .selection {
            #expect(f.player.current?.intent.target == f.c)
            #expect(f.driver.starts.last == f.driver.requests.last?.requestId)
        } else {
            #expect(f.driver.live.isEmpty)
        }
    }

    @Test("停止取消悬挂任务，迟到回包不再产生事件", arguments: Stage.allCases)
    func stop(stage: Stage) async throws {
        let f = try Fixture()
        let gate = f.driver.hold(stage)
        try f.player.play(f.a)
        await gate.entered.wait()
        f.player.stop()
        f.player.stop()
        let events = f.player.events
        #expect(events.last?.phase == .cancelled)
        gate.resume.send()
        await f.player.waitForPreparation()
        #expect(gate.cancelled)
        #expect(f.player.events == events)
        #expect(f.driver.startCalls.isEmpty)
        #expect(f.driver.live.isEmpty)
    }

    @Test("底层响应停止取消，无需手动放行即可等待任务退出", arguments: Stage.allCases)
    func cooperativeStop(stage: Stage) async throws {
        let f = try Fixture()
        let gate = f.driver.hold(stage, respondsToCancellation: true)
        let intent = try f.player.play(f.a)
        await gate.entered.wait()
        f.player.stop()
        await f.player.waitForPreparation()
        #expect(gate.cancelled)
        #expect(f.phases(intent).last == .cancelled)
        #expect(f.driver.startCalls.isEmpty)
        #expect(f.driver.live.isEmpty)
    }

    @Test("销毁时取消悬挂的预载并释放已播放资源")
    func destruction() async throws {
        let driver = Driver()
        var player: PreloadHandoffCoordinator? = try PreloadHandoffCoordinator(driver: driver, source: session())
        let released = { [weak player] in player == nil }
        try player?.play(release("A"))
        await player?.waitForPreparation()
        let token = try #require(player?.cursor)
        try player?.updateQueue(version: 1, next: release("B"), attemptId: token.attemptId)
        let gate = driver.hold(.buffering)
        try player?.progress(token, position: 96, duration: 100)
        await gate.entered.wait()
        driver.onCancel = { gate.resume.send() }
        player = nil
        try #require(released())
        await gate.exited.wait()
        #expect(gate.cancelled)
        #expect(driver.live.isEmpty)
        #expect(driver.cancellations.count == 2)
        #expect(driver.starts.count == 1)
    }
}

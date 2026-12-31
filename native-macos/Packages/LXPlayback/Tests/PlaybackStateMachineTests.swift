import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

@MainActor
@Suite("播放状态与意图归属")
struct PlaybackStateMachineTests {
    @Test("在线完整流转，十三个阶段均满足领域构造与编码契约")
    func eventContract() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        var notified: [PlaybackEvent] = []
        machine.onEvent = { notified.append($0) }
        #expect(machine.snapshot.phase == .stopped)
        let first = try machine.select()
        await machine.settle()
        #expect(first.queueVersion == 17)
        #expect(first.outputDevice == driver.outputDevice)
        #expect(driver.prepared == [first])
        #expect(driver.sources.first?.url.lastPathComponent == first.attemptId)
        #expect(machine.snapshot.durationSeconds == 120)
        machine.pause()
        machine.pause()
        machine.resume()
        machine.resume()
        await machine.settle()
        #expect(driver.pauses == [first])
        #expect(driver.starts == [first, first])
        let cursor = try #require(driver.cursor)
        machine.handleBufferingStarted(cursor: cursor)
        #expect(machine.snapshot.isBuffering)
        machine.handlePlaybackResumed(cursor: cursor)
        machine.handlePlaybackResumed(cursor: cursor)
        machine.handleEnded(cursor: cursor)
        machine.handleEnded(cursor: cursor)
        #expect(machine.snapshot.phase == .ended)
        #expect(machine.snapshot.positionSeconds == 120)
        #expect(machine.phases(for: first) == [
            .selected, .resolving, .resolved, .buffering, .mediaReady, .started,
            .paused, .resumed, .buffering, .resumed, .ended,
        ])

        let second = try machine.select()
        let third = try machine.select()
        machine.stop()
        #expect(Set([first, second, third].map(\.attemptId)).count == 3)
        #expect(machine.phases(for: second) == [.selected, .superseded])
        #expect(machine.phases(for: third) == [.selected, .stopped])
        driver.resolveError = CancellationError()
        let cancelled = try machine.select()
        await machine.settle()
        #expect(machine.phases(for: cancelled) == [.selected, .resolving, .cancelled])
        #expect(!machine.snapshot.isAutoSkipRecommended)
        driver.resolveError = PlaybackEngineError(reason: .sourceResolveFailed, message: " ")
        let failed = try machine.select()
        await machine.settle()
        #expect(machine.phases(for: failed) == [.selected, .resolving, .failed])
        #expect(machine.snapshot.lastFailure == notified.last?.failure)
        #expect(notified == machine.events)
        #expect(Set(notified.map(\.phase)) == Set(PlaybackEvent.Phase.allCases))
        #expect(zip(notified, notified.dropFirst()).allSatisfy { $0.monotonicNs < $1.monotonicNs })
        for event in notified {
            #expect((event.phase == .failed) == (event.failure != nil))
            #expect(event.failure?.message.isEmpty != true)
            let encoded = try JSONEncoder().encode(event)
            #expect(try JSONDecoder().decode(PlaybackEvent.self, from: encoded) == event)
        }
    }

    @Test("时钟回拨和消费历史不重置单调时间，非法点播不撤销原曲")
    func clockAndInvalidSelection() async throws {
        let clock = MachineClock()
        let driver = MachineDriver()
        let machine = driver.machine(clock: clock)
        let intent = try machine.select()
        await machine.settle()
        let timestamp = try #require(machine.drainEvents().last?.monotonicNs)
        clock.set(ms: 900, ns: 1)
        let summary = ReleaseIdentity(track: intent.target.track)
        #expect(throws: ContractError.invalidField("releaseKey")) {
            try machine.play(target: summary, outputDevice: "usb", queueVersion: 18)
        }
        #expect(machine.snapshot.activeIntent == intent)
        machine.stop()
        #expect(machine.events.map(\.monotonicNs) == [timestamp])
    }

    @Test("未知时长、越界和无意图拒绝定位，暂停时可定位，旧定位晚到不改新曲")
    func seek() async throws {
        let driver = MachineDriver()
        driver.duration = nil
        let machine = driver.machine()
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 0) }
        try machine.select()
        await machine.settle()
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 3) }
        machine.handleProgress(cursor: try #require(driver.cursor), positionSeconds: 4, durationSeconds: 60)
        for invalid in [-1, 60, .nan, .infinity] as [Double] {
            await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: invalid) }
        }
        machine.pause()
        try await machine.seek(to: 22)
        #expect(machine.snapshot.phase == .paused)
        #expect(machine.snapshot.positionSeconds == 22)
        #expect(driver.seeks == [22])
        let gate = Gate(.buffering, respondsToCancellation: false)
        driver.beforeSeek = { try await gate.pause() }
        let oldSeek = Task { try await machine.seek(to: 44) }
        await gate.entered.wait()
        let last = try machine.select("C")
        await machine.settle()
        gate.resume.send()
        await #expect(throws: CancellationError.self) { try await oldSeek.value }
        #expect(machine.snapshot.activeIntent == last)
        #expect(machine.snapshot.positionSeconds == 0)
    }

    @Test("从曲尾回拖后，旧游标的进度、结束、缓冲、错误和恢复通知均无效")
    func seekCursor() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        machine.handleProgress(cursor: old, positionSeconds: 119.9, durationSeconds: 120)
        try await machine.seek(to: 12)
        let current = try #require(driver.cursor)
        #expect(old != current && current.attemptId == intent.attemptId)
        let afterSeek = machine.snapshot
        machine.handleProgress(cursor: old, positionSeconds: 120, durationSeconds: 120)
        machine.handleEnded(cursor: old)
        machine.handleBufferingStarted(cursor: old)
        machine.handleFailure(cursor: old, error: AudioDeviceError.disconnected)
        #expect(machine.snapshot == afterSeek && afterSeek.positionSeconds == 12)
        machine.handleBufferingStarted(cursor: current)
        machine.handlePlaybackResumed(cursor: old)
        #expect(machine.snapshot.isBuffering)
        machine.handlePlaybackResumed(cursor: current)
        machine.handleEnded(cursor: current)
        #expect(machine.snapshot.phase == .ended)
    }

    enum SeekAtEnd: CaseIterable { case failure, cancel, success, pause, stop, replace }

    @Test("定位期间到达的原游标曲尾只在定位未提交且播放意图仍有效时结算一次", arguments: SeekAtEnd.allCases)
    func endedDuringSeek(_ action: SeekAtEnd) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        machine.handleProgress(cursor: original, positionSeconds: 119.9, durationSeconds: 120)
        let gate = Gate(.buffering, respondsToCancellation: false)
        driver.beforeSeek = {
            try await gate.pause()
            if action == .cancel { try Task.checkCancellation() }
            if action != .success { throw LocalAudioError.invalidSeek }
        }
        let seeking = Task { try await machine.seek(to: 30) }
        await gate.entered.wait()
        machine.handleEnded(cursor: original)
        machine.handleEnded(cursor: original)
        #expect(machine.snapshot.phase == .started && driver.stops.isEmpty)
        switch action {
        case .failure, .success: break
        case .cancel: seeking.cancel()
        case .pause: machine.pause()
        case .stop: machine.stop()
        case .replace: try machine.select("B")
        }
        gate.resume.send()
        switch action {
        case .success: try await seeking.value
        case .cancel: await #expect(throws: CancellationError.self) { try await seeking.value }
        default: await #expect(throws: LocalAudioError.invalidSeek) { try await seeking.value }
        }
        await machine.settle()
        let ends = machine.phases(for: intent).filter { $0 == .ended }
        switch action {
        case .failure, .cancel:
            #expect(ends.count == 1 && driver.stops == [intent])
            #expect(machine.snapshot.activeIntent == nil && machine.snapshot.phase == .ended)
            #expect(machine.snapshot.positionSeconds == 120)
        case .success:
            #expect(ends.isEmpty && machine.snapshot.positionSeconds == 30)
            machine.handleProgress(cursor: try #require(driver.cursor), positionSeconds: 31, durationSeconds: 120)
            #expect(machine.snapshot.positionSeconds == 31)
        case .pause: #expect(ends.isEmpty && machine.snapshot.phase == .paused)
        case .stop: #expect(ends.isEmpty && machine.snapshot.phase == .stopped)
        case .replace: #expect(ends.isEmpty && machine.snapshot.activeIntent == driver.starts.last && driver.starts.count == 2)
        }
    }

    @Test("缓冲中定位失败时结算原游标曲尾并取消断流计时，不触发取址重试")
    func endedDuringSeekWhileStalled() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        let timer = Gate(.buffering, respondsToCancellation: true)
        driver.sleep = { _ in try await timer.pause() }
        machine.handleBufferingStarted(cursor: original)
        await timer.entered.wait()
        driver.beforeSeek = {
            machine.handleEnded(cursor: original)
            throw LocalAudioError.invalidSeek
        }
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 30) }
        driver.beforeSeek = nil
        #expect(machine.snapshot.phase == .ended && driver.stops == [intent])
        #expect(machine.work == nil)
        machine.stop()
        await timer.exited.wait()
        #expect(timer.cancelled && driver.refreshes == [false])
    }

    @Test("已提交定位的新游标曲尾不能被旧游标通知覆盖，提交后取消仍结算新曲尾", arguments: [false, true])
    func committedSeekEnd(cancelled: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        var seeking: Task<Void, any Error>?
        driver.afterSeekCommit = { [weak driver] in
            guard let cursor = driver?.cursor else { return }
            machine.handleEnded(cursor: cursor)
            machine.handleEnded(cursor: original)
            if cancelled { seeking?.cancel() }
        }
        let task = Task { try await machine.seek(to: 119.9) }
        seeking = task
        if cancelled { await #expect(throws: CancellationError.self) { try await task.value } }
        else { try await task.value }
        driver.afterSeekCommit = nil
        #expect(machine.phases(for: intent).filter { $0 == .ended }.count == 1)
        #expect(machine.snapshot.phase == .ended && machine.snapshot.positionSeconds == 120)
        #expect(driver.stops == [intent])
    }

    @Test("定位失败时保留当前有效游标，后续进度与结束通知仍正常推进")
    func failedSeekPreservesCursor() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        _ = try machine.select()
        await machine.settle()
        let activeCursor = try #require(driver.cursor)
        machine.handleProgress(cursor: activeCursor, positionSeconds: 8, durationSeconds: 120)

        driver.beforeSeek = { throw LocalAudioError.invalidSeek }
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 40) }
        #expect(machine.snapshot.positionSeconds == 8)

        // 定位失败后，原游标仍有效。
        machine.handleProgress(cursor: activeCursor, positionSeconds: 50, durationSeconds: 120)
        #expect(machine.snapshot.positionSeconds == 50)

        // 再次有效定位后递增修订号，旧游标失效，新游标可推进到结束。
        driver.beforeSeek = nil
        try await machine.seek(to: 60)
        let nextCursor = try #require(driver.cursor)
        #expect(nextCursor.revision > activeCursor.revision)
        machine.handleProgress(cursor: activeCursor, positionSeconds: 110, durationSeconds: 120)
        #expect(machine.snapshot.positionSeconds == 60)
        machine.handleEnded(cursor: nextCursor)
        #expect(machine.snapshot.phase == .ended)
    }

    @Test("定位提交前取消时保留原游标，后续进度与结束通知仍正常推进")
    func cancelSeekBeforeCommitPreservesCursor() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        _ = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        machine.handleProgress(cursor: original, positionSeconds: 8, durationSeconds: 120)

        let gate = Gate(.buffering, respondsToCancellation: true)
        driver.beforeSeek = { try await gate.pause() }
        let task = Task { try await machine.seek(to: 40) }
        await gate.entered.wait()
        task.cancel()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(driver.cursor == original)
        #expect(machine.snapshot.positionSeconds == 8)

        machine.handleProgress(cursor: original, positionSeconds: 50, durationSeconds: 120)
        #expect(machine.snapshot.positionSeconds == 50)
        machine.handleEnded(cursor: original)
        #expect(machine.snapshot.phase == .ended)
    }

    @Test("定位已提交后取消调用任务，状态机仍同步新游标并正常推进至结束")
    func cancelSeekAfterCommitSyncsNewCursor() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        _ = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        machine.handleProgress(cursor: original, positionSeconds: 8, durationSeconds: 120)

        var seekTask: Task<Void, any Error>?
        driver.afterSeekCommit = { seekTask?.cancel() }
        let task = Task { try await machine.seek(to: 40) }
        seekTask = task
        await #expect(throws: CancellationError.self) { try await task.value }

        let committed = try #require(driver.cursor)
        #expect(committed.revision > original.revision)
        #expect(machine.snapshot.positionSeconds == 40)

        // 旧游标已失效，新游标可继续更新进度并正常结束。
        machine.handleProgress(cursor: original, positionSeconds: 99, durationSeconds: 120)
        #expect(machine.snapshot.positionSeconds == 40)
        machine.handleProgress(cursor: committed, positionSeconds: 50, durationSeconds: 120)
        #expect(machine.snapshot.positionSeconds == 50)
        machine.handleEnded(cursor: committed)
        #expect(machine.snapshot.phase == .ended)
    }

    @Test("暂停定位期间恢复须等定位完成，再次暂停可撤销待执行的起播", arguments: [true, false])
    func resumeDuringSeek(pauseAgain: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        machine.pause()
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.beforeSeek = { try await pending.pause() }
        let seeking = Task { try await machine.seek(to: 45) }
        await pending.entered.wait()
        machine.resume()
        await machine.settle()
        #expect(driver.startCalls == [intent])
        if pauseAgain { machine.pause() }
        pending.resume.send()
        try await seeking.value
        await machine.settle()
        #expect(machine.snapshot.positionSeconds == 45)
        #expect(machine.snapshot.phase == (pauseAgain ? .paused : .resumed))
        #expect(driver.starts == (pauseAgain ? [intent] : [intent, intent]))
    }

    enum SeekAction: CaseIterable { case resume, cancelSeek, pause, stop, replace }

    @Test("定位失败或提交前取消后按最新播放意图决定是否从原位置恢复", arguments: SeekAction.allCases)
    func resumeAfterFailedSeek(_ action: SeekAction) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let original = try #require(driver.cursor)
        machine.handleProgress(cursor: original, positionSeconds: 4, durationSeconds: 120)
        machine.pause()
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.beforeSeek = {
            try await pending.pause()
            if action == .cancelSeek { try Task.checkCancellation() }
            throw LocalAudioError.invalidSeek
        }
        let seeking = Task { try await machine.seek(to: 45) }
        await pending.entered.wait()
        machine.resume()
        await machine.settle()
        #expect(driver.startCalls == [intent])
        var next: PlaybackIntent?
        switch action {
        case .resume: break
        case .cancelSeek: seeking.cancel()
        case .pause: machine.pause()
        case .stop: machine.stop()
        case .replace: next = try machine.select("C")
        }
        pending.resume.send()
        if action == .cancelSeek {
            await #expect(throws: CancellationError.self) { try await seeking.value }
        } else {
            await #expect(throws: LocalAudioError.invalidSeek) { try await seeking.value }
        }
        await machine.settle()
        switch action {
        case .resume, .cancelSeek:
            #expect(machine.snapshot.phase == .resumed)
            #expect(driver.starts == [intent, intent])
            #expect(machine.snapshot.positionSeconds == 4)
            let resumed = try #require(driver.cursor)
            #expect(resumed.attemptId == original.attemptId && resumed.revision > original.revision)
            machine.handleProgress(cursor: original, positionSeconds: 99, durationSeconds: 120)
            #expect(machine.snapshot.positionSeconds == 4)
            machine.handleProgress(cursor: resumed, positionSeconds: 5, durationSeconds: 120)
            #expect(machine.snapshot.positionSeconds == 5)
        case .pause:
            #expect(machine.snapshot.phase == .paused)
            #expect(machine.snapshot.positionSeconds == 4)
            #expect(driver.startCalls == [intent])
        case .stop:
            #expect(machine.snapshot.phase == .stopped)
            #expect(driver.startCalls == [intent])
        case .replace:
            let replacement = try #require(next)
            #expect(machine.snapshot.activeIntent == replacement)
            #expect(driver.startCalls == [intent, replacement])
        }
    }

    @Test("连续选曲只启动最后一首，撤销后旧取址、缓冲的成功和失败均无效",
          arguments: [Stage.fetchingURL, .buffering], [true, false])
    func rapidSelection(stage: Stage, fail: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let gateA = driver.hold(stage)
        if fail {
            if stage == .fetchingURL { driver.resolveError = SourceErrorCode.timeout }
            else { driver.prepareError = OnlinePlaybackError.interrupted }
        }
        let first = try machine.select("A")
        await gateA.entered.wait()
        let workA = try #require(machine.work)
        let gateB = driver.hold(.fetchingURL)
        driver.resolveError = URLError(.timedOut)
        driver.prepareError = nil
        let second = try machine.select("B")
        await gateB.entered.wait()
        let workB = try #require(machine.work)
        driver.resolveError = nil
        let last = try machine.select("C")
        await machine.settle()
        let current = machine.snapshot
        let events = machine.events
        #expect(workA.isCancelled && workB.isCancelled)
        gateB.resume.send()
        gateA.resume.send()
        await workA.value
        await workB.value
        for old in [first, second] {
            let cursor = PlaybackCursor(attemptId: old.attemptId, revision: 0)
            machine.handleEnded(cursor: cursor)
            machine.handleBufferingStarted(cursor: cursor)
            machine.handlePlaybackResumed(cursor: cursor)
            machine.handleFailure(cursor: cursor, error: AudioDeviceError.disconnected)
            machine.handleProgress(cursor: cursor, positionSeconds: 18, durationSeconds: 30)
            #expect(machine.phases(for: old).last == .superseded)
        }
        #expect(machine.snapshot == current)
        #expect(current.phase == .started && current.activeIntent == last)
        #expect(current.lastFailure == nil && !current.isAutoSkipRecommended)
        #expect(machine.events == events)
        #expect(driver.prepared == (stage == .buffering ? [first, last] : [last]))
        #expect(driver.startCalls == [last])
        #expect(driver.stops == [first, second])
        #expect(driver.sleeps.isEmpty)
    }

    @Test("取址或缓冲时暂停，允许就绪但显式恢复前不调用起播", arguments: [Stage.fetchingURL, .buffering])
    func pausedPreparation(stage: Stage) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let pending = driver.hold(stage)
        let intent = try machine.select()
        await pending.entered.wait()
        machine.pause()
        #expect(machine.snapshot.phase == .paused)
        pending.resume.send()
        await machine.settle()
        machine.handlePlaybackResumed(cursor: PlaybackCursor(attemptId: intent.attemptId, revision: 0))
        #expect(machine.snapshot.phase == .paused)
        #expect(!machine.snapshot.isBuffering)
        #expect(driver.startCalls.isEmpty)
        #expect(driver.prepared == [intent])
        #expect(machine.phases(for: intent).contains(.mediaReady))
        machine.resume()
        await machine.settle()
        #expect(driver.startCalls == [intent])
        #expect(driver.requests == [intent])
        #expect(machine.snapshot.phase == .started)
    }

    @Test("暂停期间首次取址超时不重试或跳歌，显式恢复后重新准备")
    func pausedTimeout() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        driver.resolveError = SourceErrorCode.timeout
        let pending = driver.hold(.fetchingURL)
        let intent = try machine.select()
        await pending.entered.wait()
        machine.pause()
        pending.resume.send()
        await machine.settle()
        #expect(machine.snapshot.phase == .paused && machine.snapshot.activeIntent == intent)
        #expect(!machine.snapshot.isAutoSkipRecommended)
        #expect(driver.sleeps.isEmpty && driver.startCalls.isEmpty)
        driver.resolveError = nil
        machine.resume()
        await machine.settle()
        #expect(driver.refreshes == [false, true])
        #expect(driver.starts == [intent])
        #expect(machine.snapshot.phase == .started)
    }

    @Test("驱动等待实际起播期间暂停，迟到确认不能覆盖用户操作")
    func pauseDuringStart() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let pending = driver.hold(.binding)
        let intent = try machine.select()
        await pending.entered.wait()
        let previous = try #require(machine.work)
        machine.pause()
        pending.resume.send()
        await previous.value
        #expect(machine.snapshot.phase == .paused)
        #expect(driver.starts.isEmpty && driver.pauses == [intent])
        machine.resume()
        await machine.settle()
        #expect(driver.starts == [intent])
        #expect(machine.phases(for: intent).filter { $0 == .started }.count == 1)
    }

    @Test("停止后取址、缓冲或起播迟到不恢复、不重试、不建议跳歌", arguments: Stage.allCases, [true, false])
    func stopped(stage: Stage, timeout: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let pending = driver.hold(stage)
        if timeout {
            switch stage {
            case .fetchingURL: driver.resolveError = SourceErrorCode.timeout
            case .buffering: driver.prepareError = URLError(.timedOut)
            case .binding: driver.startError = OnlinePlaybackError.interrupted
            }
        }
        let intent = try machine.select()
        await pending.entered.wait()
        let old = try #require(machine.work)
        machine.stop()
        let events = machine.events
        pending.resume.send()
        await old.value
        let cursor = driver.cursor ?? PlaybackCursor(attemptId: intent.attemptId, revision: 0)
        machine.handleFailure(cursor: cursor, error: SourceErrorCode.timeout)
        machine.handlePlaybackResumed(cursor: cursor)
        machine.handleEnded(cursor: cursor)
        #expect(old.isCancelled)
        #expect(machine.snapshot == PlaybackMachineSnapshot())
        #expect(events.last?.phase == .stopped)
        #expect(machine.events == events)
        #expect(driver.startCalls.count == (stage == .binding ? 1 : 0))
        if stage == .binding && timeout {
            #expect(driver.deliveredStartError as? OnlinePlaybackError == .interrupted)
        }
        #expect(driver.starts.isEmpty && driver.sleeps.isEmpty)
        #expect(driver.stops == [intent])
    }

    @Test("就绪通知同步停止或暂停，返回后不抢播", arguments: [true, false])
    func reentrantReadiness(stop: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        machine.onEvent = { [weak machine] event in
            guard event.phase == .mediaReady else { return }
            if stop { machine?.stop() } else { machine?.pause() }
        }
        try machine.select()
        await machine.settle()
        #expect(machine.snapshot.phase == (stop ? .stopped : .paused))
        #expect(driver.startCalls.isEmpty)
    }

    @Test("前曲被替换的同步通知中暂停、停止或点播第三首，每个意图均有完整事件",
          arguments: RecoveryControl.allCases)
    func reenterSelection(action: RecoveryControl) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let first = try machine.select("A")
        var notified: [PlaybackEvent] = []
        machine.onEvent = { [weak machine] event in
            notified.append(event)
            guard let machine, event.intent == first, event.phase == .superseded else { return }
            switch action {
            case .pause: machine.pause()
            case .stop: machine.stop()
            case .replace:
                do { try machine.select("C") } catch { Issue.record(error) }
            }
        }
        let second = try machine.select("B")
        await machine.settle()
        #expect(machine.phases(for: first) == [.selected, .superseded])
        #expect(notified == Array(machine.events.dropFirst()))
        #expect(notified.prefix(2).map(\.phase) == [.superseded, .selected])
        switch action {
        case .pause:
            #expect(machine.snapshot.activeIntent == second && machine.snapshot.phase == .paused)
            #expect(driver.startCalls.isEmpty)
            machine.stop()
            #expect(machine.phases(for: second).last == .stopped)
        case .stop:
            #expect(machine.phases(for: second) == [.selected, .stopped])
            #expect(machine.snapshot == PlaybackMachineSnapshot())
            #expect(driver.requests.isEmpty)
        case .replace:
            #expect(machine.phases(for: second) == [.selected, .superseded])
            let third = try #require(machine.snapshot.activeIntent)
            #expect(third.target.track.id?.value == "C" && driver.starts == [third])
        }
    }

    @Test("取消旧加载时同步点播第三首，不能清除新任务或覆盖新意图", arguments: [true, false])
    func cancelSelectsAgain(stop: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let gate = Gate(.buffering, respondsToCancellation: false)
        driver.loader = { [weak machine] _ in
            try await withTaskCancellationHandler {
                try await gate.pause()
            } onCancel: { [weak machine] in
                MainActor.assumeIsolated {
                    do { try machine?.select("C") } catch { Issue.record(error) }
                }
            }
            throw LocalAudioError.truncated
        }
        let first = try machine.play(target: localRelease("/合成/首曲.wav"), outputDevice: "usb", queueVersion: 1)
        await gate.entered.wait()
        let oldWork = try #require(machine.work)
        if stop { machine.stop() } else { try machine.select("B") }
        #expect(machine.work != nil)
        #expect(machine.snapshot.activeIntent?.target.track.id?.value == "C")
        gate.resume.send()
        await oldWork.value
        await machine.settle()
        #expect(machine.phases(for: first).last == (stop ? .stopped : .superseded))
        #expect(machine.snapshot.phase == .started)
        #expect(driver.starts.map { $0.target.track.id?.value } == ["C"])
    }
}

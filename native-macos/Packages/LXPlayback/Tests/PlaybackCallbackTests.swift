import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

@MainActor
@Suite("驱动提交与状态机确认之间的通知")
struct PlaybackCallbackTests {
    @Test("成功回拖只接收新游标进度，旧解码错误或超时均不得抢占", arguments: [false, true])
    func oldFailureAfterCommit(timeout: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        machine.handleProgress(cursor: old, positionSeconds: 119.9, durationSeconds: 120)
        driver.afterSeekCommit = { [weak driver] in
            guard let cursor = driver?.cursor else { return }
            if timeout { machine.handleFailure(cursor: old, error: URLError(.timedOut)) }
            else { machine.handleFailure(cursor: old, error: OnlinePlaybackError.invalidWAV) }
            machine.handleProgress(cursor: cursor, positionSeconds: 31, durationSeconds: 120)
        }
        defer { driver.afterSeekCommit = nil }
        try await machine.seek(to: 30)
        await machine.settle()
        #expect(machine.snapshot.activeIntent == intent && machine.snapshot.phase == .started)
        #expect(machine.snapshot.positionSeconds == 31 && !machine.snapshot.isAutoSkipRecommended)
        #expect(driver.refreshes == [false] && driver.stops.isEmpty && driver.seeks == [30])
    }

    @Test("新游标失败按已提交位置结算，提交后取消也不得吞掉驱动错误", arguments: [false, true])
    func newFailureAfterCommit(cancelled: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        var task: Task<Void, any Error>?
        driver.afterSeekCommit = { [weak driver] in
            guard let cursor = driver?.cursor else { return }
            machine.handleEnded(cursor: old)
            machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.invalidWAV)
            machine.handleEnded(cursor: cursor)
            if cancelled { task?.cancel() }
        }
        defer { driver.afterSeekCommit = nil }
        let seek = Task { try await machine.seek(to: 30) }
        task = seek
        if cancelled { await #expect(throws: CancellationError.self) { try await seek.value } }
        else { try await seek.value }
        #expect(machine.snapshot.phase == .failed && machine.snapshot.positionSeconds == 30)
        #expect(machine.snapshot.lastFailure?.reason == .decodeFailed && driver.stops == [intent])
        #expect(machine.phases(for: intent).suffix(2) == [.started, .failed])
    }

    @Test("定位失败时延后到驱动返回再按原游标处理故障，暂停可撤销", arguments: [false, true])
    func oldFailureOnRejectedSeek(pause: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        driver.beforeSeek = {
            machine.handleFailure(cursor: old, error: OnlinePlaybackError.invalidWAV)
            #expect(machine.snapshot.phase == .started)
            if pause { machine.pause() }
            throw LocalAudioError.invalidSeek
        }
        defer { driver.beforeSeek = nil }
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 30) }
        #expect(machine.snapshot.phase == (pause ? .paused : .failed))
        #expect(driver.stops == (pause ? [] : [intent]))
    }

    @Test("定位提交期间的缓冲、恢复及进度按游标和顺序生效", arguments: [false, true])
    func seekBuffering(progress: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        driver.afterSeekCommit = { [weak driver] in
            guard let cursor = driver?.cursor else { return }
            machine.handleBufferingStarted(cursor: cursor)
            machine.handleBufferingStarted(cursor: cursor)
            machine.handlePlaybackResumed(cursor: old)
            if progress { machine.handleProgress(cursor: cursor, positionSeconds: 31, durationSeconds: 120) }
            else { machine.handlePlaybackResumed(cursor: cursor) }
        }
        defer { driver.afterSeekCommit = nil }
        try await machine.seek(to: 30)
        await machine.settle()
        #expect(machine.phases(for: intent).suffix(3) == [.started, .buffering, .resumed])
        #expect(machine.snapshot.positionSeconds == (progress ? 31 : 30))
        #expect(driver.refreshes == [false] && machine.work == nil)
    }

    @Test("定位后缓冲未恢复时保留计时，按新位置重新取址")
    func newStallAfterSeek() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        driver.afterSeekCommit = { [weak driver] in
            guard let cursor = driver?.cursor else { return }
            driver?.afterSeekCommit = nil
            machine.handleBufferingStarted(cursor: cursor)
        }
        try await machine.seek(to: 30)
        await machine.settle()
        #expect(driver.sleeps.first == .seconds(10))
        #expect(driver.refreshes == [false, true] && driver.seeks == [30, 30])
        #expect(machine.phases(for: intent).last == .resumed)
    }

    @Test("旧断流计时在定位期间到期，定位成功按新游标恢复，失败才刷新原位置", arguments: [true, false])
    func stalledTimerDuringSeek(commit: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        try machine.select()
        await machine.settle()
        let old = try #require(driver.cursor)
        let clock = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { _ in try await clock.pause() }
        machine.handleProgress(cursor: old, positionSeconds: 119.9, durationSeconds: 120)
        machine.handleBufferingStarted(cursor: old)
        await clock.entered.wait()
        let timer = try #require(machine.work)
        driver.sleep = nil
        driver.beforeSeek = { [weak driver] in
            driver?.beforeSeek = nil
            clock.resume.send()
            await timer.value
            #expect(driver?.stops.isEmpty == true)
            if !commit { throw LocalAudioError.invalidSeek }
        }
        driver.afterSeekCommit = { [weak driver] in
            if commit, let cursor = driver?.cursor { machine.handlePlaybackResumed(cursor: cursor) }
        }
        defer { driver.afterSeekCommit = nil }
        if commit { try await machine.seek(to: 30) }
        else { await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 30) } }
        await machine.settle()
        #expect(driver.refreshes == (commit ? [false] : [false, true]))
        #expect(machine.snapshot.positionSeconds == (commit ? 30 : 119.9))
        #expect(machine.snapshot.phase == .resumed && machine.work == nil)
    }

    @Test("定位失败回放原游标时，恢复前的超时不能提前结束第二次缓冲", arguments: [true, false])
    func previousStallExpiresAfterRecovery(progress: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let cursor = try #require(driver.cursor)
        let clock = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { _ in try await clock.pause() }
        machine.handleBufferingStarted(cursor: cursor)
        await clock.entered.wait()
        let timer = try #require(machine.work)
        driver.beforeSeek = { [weak driver] in
            driver?.beforeSeek = nil
            if progress { machine.handleProgress(cursor: cursor, positionSeconds: 1, durationSeconds: 120) }
            else { machine.handlePlaybackResumed(cursor: cursor) }
            machine.handleBufferingStarted(cursor: cursor)
            clock.resume.send()
            await timer.value
            throw LocalAudioError.invalidSeek
        }
        let next = Gate(.buffering, respondsToCancellation: false)
        driver.sleep = { _ in try await next.pause() }
        await #expect(throws: LocalAudioError.invalidSeek) { try await machine.seek(to: 30) }
        #expect(machine.snapshot.phase == .buffering && driver.stops.isEmpty)
        machine.handleProgress(cursor: cursor, positionSeconds: 2, durationSeconds: 120)
        #expect(machine.snapshot.phase == .resumed && machine.snapshot.positionSeconds == 2)
        #expect(machine.phases(for: intent).suffix(4) == [.buffering, .resumed, .buffering, .resumed])
        next.resume.send()
        machine.stop()
        await machine.settle()
    }

    @Test("实际起播到驱动返回之间的曲尾或故障在 started 后仅生效一次", arguments: [false, true])
    func terminalDuringStart(failure: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        driver.afterStartCommit = { cursor in
            machine.handleProgress(cursor: cursor, positionSeconds: 15, durationSeconds: 120)
            if failure { machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.invalidWAV) }
            machine.handleEnded(cursor: cursor)
            machine.handleFailure(cursor: cursor, error: URLError(.timedOut))
        }
        defer { driver.afterStartCommit = nil }
        let intent = try machine.select()
        await machine.settle()
        #expect(machine.phases(for: intent).suffix(2) == [.started, failure ? .failed : .ended])
        #expect(machine.snapshot.positionSeconds == (failure ? 15 : 120))
        #expect(machine.snapshot.activeIntent == nil && driver.stops == [intent] && driver.refreshes == [false])
    }

    @Test("起播通知中暂停、停止或换曲时丢弃尚未结算的旧通知", arguments: RecoveryControl.allCases)
    func reentrantStart(action: RecoveryControl) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        driver.afterStartCommit = { [weak driver] cursor in
            driver?.afterStartCommit = nil
            machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.invalidWAV)
        }
        machine.onEvent = { [weak machine] event in
            guard event.phase == .started, let machine else { return }
            machine.onEvent = nil
            switch action {
            case .pause: machine.pause()
            case .stop: machine.stop()
            case .replace:
                do { try machine.select("B") } catch { Issue.record(error) }
            }
        }
        let first = try machine.select()
        await machine.settle()
        #expect(!machine.phases(for: first).contains(.failed))
        switch action {
        case .pause:
            machine.resume()
            await machine.settle()
            #expect(machine.snapshot.phase == .resumed && driver.starts == [first, first])
        case .stop: #expect(machine.snapshot.phase == .stopped)
        case .replace: #expect(machine.snapshot.activeIntent?.target.track.id?.value == "B")
        }
    }

    @Test("started 回调中的迟到缓冲不能抢在驱动已经发出的曲尾之前")
    func startNoticeOrdering() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        driver.afterStartCommit = { cursor in machine.handleEnded(cursor: cursor) }
        defer { driver.afterStartCommit = nil }
        machine.onEvent = { [weak machine, weak driver] event in
            if event.phase == .started, let cursor = driver?.cursor {
                machine?.handleBufferingStarted(cursor: cursor)
            }
        }
        let intent = try machine.select()
        await machine.settle()
        #expect(machine.phases(for: intent).suffix(2) == [.started, .ended])
        #expect(driver.refreshes == [false] && driver.stops == [intent])
    }

    @Test("结算中的缓冲或恢复回调不得让迟到终态抢在先到终态之前",
          arguments: [false, true], [false, true])
    func nestedTerminal(seeking: Bool, endedFirst: Bool) async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        var duringCommit: PlaybackCursor?
        func terminal(_ cursor: PlaybackCursor, ended: Bool) {
            if ended { machine.handleEnded(cursor: cursor) }
            else { machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.invalidWAV) }
        }
        func send(_ cursor: PlaybackCursor) {
            duringCommit = cursor
            machine.handleBufferingStarted(cursor: cursor)
            if seeking { machine.handlePlaybackResumed(cursor: cursor) }
            terminal(cursor, ended: endedFirst)
        }
        machine.onEvent = { event in
            if event.phase == (seeking ? .resumed : .buffering), let cursor = duringCommit {
                terminal(cursor, ended: !endedFirst)
            }
        }
        defer {
            machine.onEvent = nil
            driver.afterStartCommit = nil
            driver.afterSeekCommit = nil
        }
        if !seeking { driver.afterStartCommit = send }
        let intent = try machine.select()
        await machine.settle()
        if seeking {
            driver.afterSeekCommit = { [weak driver] in
                if let cursor = driver?.cursor { send(cursor) }
            }
            try await machine.seek(to: 30)
            await machine.settle()
        }
        let terminalPhases = machine.phases(for: intent).filter { $0 == .ended || $0 == .failed }
        #expect(terminalPhases == [endedFirst ? .ended : .failed])
        #expect(machine.snapshot.positionSeconds == (endedFirst ? 120 : (seeking ? 30 : 0)))
        #expect(driver.stops == [intent] && driver.refreshes == [false])
    }
}

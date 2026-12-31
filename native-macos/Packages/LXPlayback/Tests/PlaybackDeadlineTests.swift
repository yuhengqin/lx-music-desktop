import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

@Suite("取址、媒体准备与实际起播的阶段限时")
@MainActor
struct PlaybackDeadlineTests {
    @Test("下游不返回且忽略取消时各阶段仍能结束，迟到结果不得起播", arguments: Stage.allCases)
    func nonCooperativeDriver(stage: Stage) async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(maxRetries: 0, resolveTimeout: .milliseconds(100),
                                                    mediaTimeout: .milliseconds(100)))
        let pending = driver.hold(stage)
        let intent = try machine.select()
        await pending.entered.wait()
        let blocked = try #require(machine.work)
        let end = ContinuousClock.now + .seconds(2)
        while machine.snapshot.phase != .failed && ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(machine.snapshot.phase == .failed && machine.snapshot.activeIntent == nil)
        let reason: PlaybackFailureReason = switch stage {
        case .fetchingURL: .sourceResolveFailed
        case .buffering: .networkFailed
        case .binding: .deviceBindFailed
        }
        #expect(machine.snapshot.lastFailure?.reason == reason)
        #expect(driver.stops == [intent])
        #expect(blocked.isCancelled)
        let before = machine.snapshot
        pending.resume.send()
        await blocked.value
        await machine.settle()
        #expect(machine.snapshot == before && driver.starts.isEmpty)
        #expect(machine.phases(for: intent).filter { $0 == .failed }.count == 1)
    }

    @Test("首次超时在预算内恢复，旧任务迟到不能清空新的游标或预算", arguments: [Stage.fetchingURL, .buffering])
    func retryWhilePreviousHangs(stage: Stage) async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(maxRetries: 1, baseDelay: .zero,
                                                   resolveTimeout: .milliseconds(120), mediaTimeout: .milliseconds(120)))
        let pending = driver.hold(stage)
        let intent = try machine.select()
        await pending.entered.wait()
        let late = try #require(machine.work)
        let end = ContinuousClock.now + .seconds(2)
        while machine.snapshot.phase != .started && ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(driver.refreshes == [false, true] && driver.starts == [intent])
        #expect(machine.snapshot.retryCount == 1 && machine.snapshot.lastFailure == nil)
        let current = driver.cursor
        pending.resume.send()
        await late.value
        #expect(driver.cursor == current && driver.starts == [intent])
        #expect(machine.snapshot.phase == .started && machine.snapshot.retryCount == 1)
    }

    @Test("换曲或停止后不再接收旧的各阶段超时", arguments: Stage.allCases)
    func supersedeDeadline(stage: Stage) async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(resolveTimeout: .milliseconds(100), mediaTimeout: .milliseconds(100)))
        let pending = driver.hold(stage)
        let first = try machine.select()
        await pending.entered.wait()
        let old = try #require(machine.work)
        let second = try machine.select("下一首")
        await machine.settle()
        try await Task.sleep(for: .milliseconds(140))
        pending.resume.send()
        await old.value
        #expect(machine.phases(for: first).last == .superseded && driver.starts == [second])
        #expect(machine.snapshot.activeIntent == second && machine.snapshot.lastFailure == nil)
        machine.stop()
        #expect(driver.stops == [first, second])
    }

    @Test("本地元数据超时不发起网络取址，暂停状态不建议跳歌")
    func pausedLocalDeadline() async throws {
        let driver = MachineDriver()
        let machine = driver.machine(policy: .init(mediaTimeout: .milliseconds(100)))
        let pending = Gate(.buffering, respondsToCancellation: false)
        driver.loader = { _ in
            try await pending.pause()
            return LocalTrackSnapshot(title: "本地", singer: "", album: "", durationSeconds: 1,
                                      interval: "00:01", cover: nil, lyrics: nil)
        }
        try machine.play(target: localRelease("/synthetic/deadline.flac"), outputDevice: "usb", queueVersion: 1)
        await pending.entered.wait()
        let old = try #require(machine.work)
        machine.pause()
        let end = ContinuousClock.now + .seconds(2)
        while machine.snapshot.phase != .failed && ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(machine.snapshot.lastFailure?.reason == .decodeFailed && !machine.snapshot.isAutoSkipRecommended)
        pending.resume.send()
        await old.value
        #expect(driver.requests.isEmpty && driver.prepared.isEmpty && machine.snapshot.currentMetadata == nil)
    }
}

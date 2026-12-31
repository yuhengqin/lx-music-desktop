import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

@MainActor
@Suite("异步媒体控制与起播顺序")
struct PlaybackControlTests {
    @Test("未起播时的暂停定位和媒体刷新都把确认位置交给新起播")
    func startAtConfirmedPosition() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let pending = driver.hold(.buffering)
        let intent = try machine.select()
        await pending.entered.wait()
        machine.pause()
        pending.resume.send()
        await machine.settle()
        try await machine.seek(to: 23.5)
        #expect(driver.startCalls.isEmpty)
        machine.resume()
        await machine.settle()
        #expect(driver.startPositions == [23.5])
        let cursor = try #require(driver.cursor)
        machine.handleProgress(cursor: cursor, positionSeconds: 38, durationSeconds: 120)
        machine.handleFailure(cursor: cursor, error: OnlinePlaybackError.interrupted)
        await machine.settle()
        #expect(driver.startPositions == [23.5, 38])
        #expect(machine.phases(for: intent).filter { $0 == .started }.count == 1)
    }

    @Test("真实流核心的异步暂停必须先于恢复完成")
    func pauseAndResumeStream() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let intent = try machine.select()
        await machine.settle()
        let stream = OnlineStreamPlayer()
        let request = try SourceRequest(requestId: "fixture", scriptId: "local", scriptVersion: nil,
            scriptRevision: "fixed", generation: 1, action: .musicUrl, target: intent.target, accountScope: "fixture")
        let pending = Gate(.fetchingURL, respondsToCancellation: true)
        await stream.select(intent, primary: request) { _ in
            try await pending.pause()
            throw CancellationError()
        }
        await pending.entered.wait()
        let entered = Signal(), release = Signal(), completed = Signal()
        driver.onPause = {
            entered.send()
            await release.wait()
            await stream.pause()
            completed.send()
        }
        driver.beforeStart = { await stream.resume() }
        machine.pause()
        machine.resume()
        await entered.wait()
        try await Task.sleep(for: .milliseconds(30))
        #expect(driver.startCalls == [intent])
        release.send()
        await completed.wait()
        await machine.settle()
        #expect(driver.starts == [intent, intent] && machine.snapshot.phase == .resumed)
        #expect(await !stream.paused)
        let events = await stream.events
        #expect(Array(events.suffix(2)) == [.paused, .resumed])
        await stream.cancelAndWait()
        #expect(await stream.state == .cancelled)
    }

    @Test("暂停后的定位及停止后的新准备都不能越过未完成的控制")
    func seekThenReplace() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let first = try machine.select()
        await machine.settle()
        let paused = Signal(), stopEntered = Signal(), stopped = Signal()
        driver.onPause = { await paused.wait() }
        driver.onStop = {
            stopEntered.send()
            await stopped.wait()
        }
        machine.pause()
        let seek = Task { try await machine.seek(to: 35) }
        try await Task.sleep(for: .milliseconds(30))
        #expect(driver.seeks.isEmpty)
        paused.send()
        try await seek.value
        #expect(machine.snapshot.positionSeconds == 35 && driver.seeks == [35])
        machine.stop()
        #expect(driver.stops == [first] && machine.snapshot.phase == .stopped)
        let second = try machine.select("B")
        await stopEntered.wait()
        try await Task.sleep(for: .milliseconds(30))
        #expect(driver.prepared == [first])
        stopped.send()
        await machine.settle()
        #expect(driver.starts == [first, second])
    }

    @Test("恢复等待暂停确认时切歌，先后完成旧暂停与停止且不再重启旧曲")
    func replaceDuringResume() async throws {
        let driver = MachineDriver()
        let machine = driver.machine()
        let first = try machine.select()
        await machine.settle()
        let entered = Signal(), release = Signal()
        var order: [String] = []
        driver.onPause = {
            entered.send()
            await release.wait()
            order.append("暂停")
        }
        driver.onStop = { order.append("停止") }
        driver.beforeStart = { order.append("起播") }
        machine.pause()
        machine.resume()
        await entered.wait()
        let resumed = try #require(machine.work)
        let next = try machine.select("B")
        #expect(resumed.isCancelled)
        release.send()
        await resumed.value
        await machine.settle()
        #expect(order == ["暂停", "停止", "起播"])
        #expect(driver.starts == [first, next])
        #expect(!machine.phases(for: first).contains(.resumed))
    }
}

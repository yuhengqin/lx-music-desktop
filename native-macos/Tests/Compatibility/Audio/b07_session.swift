import Foundation
import LXPlayback
import LXAudio
import CryptoKit
import LXDomain

// LXAudioTests 不依赖 LXPlayback。独立链接同工作树的 Release 静态库，保留 C03 的实际驱动。
@main
struct SessionProbe {
    enum Failure: Error { case preparation(Int), events(Int), ownership }

    @MainActor
    static func main() async throws {
        if CommandLine.arguments[1] == "--route" {
            print(try route())
            return
        }
        let clock = CommandLine.arguments.contains("--device-clock")
        let file = URL(fileURLWithPath: CommandLine.arguments[1])
        let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file,
                                        sourceMode: .memory, output: clock ? .hardware(.init()) : .offline)
        let queue = PlayerQueue(count: 25) { index in
            let json = #"{"id":"local_\#(index)","source":"local","meta":{"songId":"\#(index)"}}"#
            return try PlayerTrack(title: String(index), music: LegacyJSON(Data(json.utf8)), quality: nil)
        }
        if clock { return try await measureClock(session, queue: queue, file: file) }
        try session.play(queue, at: 0)
        await session.waitForPreparation()
        let initial = session.drainEvents().filter { $0.phase == .started }
        guard initial.count == 1, session.renderedFrames == 1 else { throw Failure.preparation(0) }
        var owner = initial[0].intent.attemptId
        var gaps = [Double](), seeks = [Double]()
        var overlap = 0, interruptions = 0
        for i in 0..<24 {
            // 起播已经消费首帧。自然结束只留下最后一帧，定位保留窗口内候选。
            try await session.advance(frames: 88_063)
            await session.waitForPreparation()
            if i % 3 == 1 {
                try await session.advance(frames: 159_999 - 88_064)
            } else if i % 3 == 2 {
                let start = DispatchTime.now().uptimeNanoseconds
                try await session.seek(to: 15)
                try await session.advance(frames: 1)
                seeks.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
                try await session.advance(frames: 4095)
            }
            guard session.preloadState == .ready else { throw Failure.preparation(i + 1) }
            let frames = session.renderedFrames
            if i % 3 == 1 { try await session.advance(frames: 1) } else { try session.skip(1) }
            await session.waitForPreparation()
            let events = session.drainEvents()
            let starts = events.filter { $0.phase == .started }
            let terminal: PlaybackEvent.Phase = i % 3 == 1 ? .ended : .superseded
            guard starts.count == 1, let start = starts.first, start.intent.preloadId != nil,
                  start.intent.target.track.id?.value == "local_\(i + 1)",
                  let end = events.first(where: { $0.phase == terminal && $0.intent.attemptId == owner }),
                  session.snapshot.state == .playing, session.snapshot.index == i + 1
            else { throw Failure.events(i + 1) }
            if events.firstIndex(of: start)! < events.firstIndex(of: end)! { overlap += 1 }
            interruptions += events.filter { [.failed, .paused, .cancelled, .stopped].contains($0.phase) }.count
            if session.renderedFrames - frames != (i % 3 == 1 ? 2 : 1) { interruptions += 1 }
            owner = start.intent.attemptId
            gaps.append((Double(start.monotonicNs) - Double(end.monotonicNs)) / 1e6)
        }
        try await session.shutdown()
        guard session.driverStarts == 25 else { throw Failure.ownership }
        let result: [String: Any] = ["ms": gaps, "seekMs": seeks, "starts": session.driverStarts,
            "frames": session.renderedFrames, "peakInt16": session.pcmPeak,
            "overlap": overlap, "interruptions": interruptions]
        print(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
    }

    static func route() throws -> String {
        guard let device = try CoreAudioBackend.outputDevices().first(where: \.isSystemDefault)
        else { throw Failure.ownership }
        return Data(SHA256.hash(data: Data("\(device.uid)/\(device.sampleRate)".utf8))).base64EncodedString()
    }

    // 只比较两端的手动预载切歌至媒体时钟到达 50 ms，不推断扬声器间隙。
    @MainActor
    static func measureClock(_ session: PlayerSession, queue: PlayerQueue, file: URL) async throws {
        let data = try Data(contentsOf: file)
        guard data.count == 320044, data.dropFirst(44).allSatisfy({ $0 == 0 }) else { throw Failure.ownership }
        let device = try route()
        var ms = [Double](), positions = [Double](), dispatchMs = [Double](), startedMs = [Double]()
        func wait(_ index: Int, position: Double) async throws {
            let deadline = ContinuousClock.now + .seconds(6)
            repeat {
                try await session.advance()
                guard session.snapshot.state == .playing, session.snapshot.index == index,
                      ContinuousClock.now < deadline else { throw Failure.events(index) }
                if session.snapshot.position >= position { return }
                try await Task.sleep(for: .milliseconds(10))
            } while true
        }
        try session.play(queue, at: 0)
        await session.waitForPreparation()
        try await wait(0, position: 0.05)
        guard let first = session.drainEvents().first(where: { $0.phase == .started }) else { throw Failure.ownership }
        var owner = first.intent.attemptId
        for i in 1...20 {
            try await session.seek(to: 12)
            try await wait(i - 1, position: 15.1)
            await session.waitForPreparation()
            // 等待预载期间旧曲仍在播放，重新读取实际切换位置。
            try await session.advance()
            guard session.snapshot.index == i - 1, session.preloadState == .ready, try route() == device
            else { throw Failure.preparation(i) }
            positions.append(session.snapshot.position)
            let start = DispatchTime.now().uptimeNanoseconds
            try session.skip(1)
            let dispatched = DispatchTime.now().uptimeNanoseconds
            await session.waitForPreparation()
            let started = DispatchTime.now().uptimeNanoseconds
            try await wait(i, position: 0.05)
            ms.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
            dispatchMs.append(Double(dispatched - start) / 1e6)
            startedMs.append(Double(started - start) / 1e6)
            let events = session.drainEvents()
            let starts = events.filter { $0.phase == .started }
            guard starts.count == 1, let next = starts.first, next.intent.preloadId != nil,
                  next.intent.target.track.id?.value == "local_\(i)",
                  let end = events.firstIndex(where: { $0.phase == .superseded && $0.intent.attemptId == owner }),
                  let begin = events.firstIndex(of: next), end < begin,
                  !events.contains(where: { [.failed, .paused, .cancelled, .stopped].contains($0.phase) })
            else { throw Failure.events(i) }
            owner = next.intent.attemptId
        }
        try await session.shutdown()
        guard session.driverStarts == 21, try route() == device else { throw Failure.ownership }
        let result: [String: Any] = ["ms": ms, "positions": positions, "device": device,
            "dispatchMs": dispatchMs, "startedMs": startedMs,
            "sha256": SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
            "starts": session.driverStarts, "thresholdMs": 50, "pollMs": 10, "output": "default"]
        print(String(decoding: try JSONSerialization.data(withJSONObject: result), as: UTF8.self))
    }
}

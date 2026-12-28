import Foundation
import LXPlayback
import LXDomain

// LXAudioTests 不依赖 LXPlayback。独立链接同工作树的 Release 静态库，保留 C03 的实际驱动。
@main
struct SessionProbe {
    enum Failure: Error { case preparation(Int), events(Int), ownership }

    @MainActor
    static func main() async throws {
        let file = URL(fileURLWithPath: CommandLine.arguments[1])
        let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file,
                                        sourceMode: .memory, output: .offline)
        let queue = PlayerQueue(count: 25) { index in
            let json = #"{"id":"local_\#(index)","source":"local","meta":{"songId":"\#(index)"}}"#
            return try PlayerTrack(title: String(index), music: LegacyJSON(Data(json.utf8)), quality: nil)
        }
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
}

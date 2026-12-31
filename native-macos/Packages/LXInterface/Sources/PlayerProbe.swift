import AppKit
import LXAudio
import LXDomain
import LXPlayback
import LXSource

private struct ProbeError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

private struct PlayerReport: Encodable {
    let pid = getpid()
    let adapterKind = FixturePlaylistAdapter.kind
    let loadedRows: Int
    let matches: Int
    let sourceMode: String
    let transport: String
    let initialOutput: String
    let output: String
    let outputGeneration: UInt64
    let window: Bool
    let hiddenNs: String
    let resumedNs: String
    let hostPID: Int32?
    let hostFault: String
    let sourceRequests: Int
    let renderedFrames: Int
    let pcmPeak: Int
    let streamFrames: Int
    let driverStarts: Int
    let startedCounts: [String: Int]
    let events: [PlaybackEvent]
}

@MainActor
public enum PlayerProbe {
    private static func verifyUnavailable(_ options: PlayerOptions, session: PlayerSession) async throws {
        let model = PlaylistViewModel()
        await model.request(.fiftyThousand, from: options.fixtures, keyword: "Track").value
        guard let adapter = model.result?.fixtureAdapter, try adapter.anchor(at: 3)?.id.value == "local_5" else {
            throw ProbeError("宿主不可用，未找到本地测试曲目")
        }
        try session.play(adapter.playerQueue(localOnly: false), at: 3)
        await session.waitForPreparation()
        for _ in 0..<5 { try await session.advance() }
        let events = session.drainEvents()
        guard events.filter({ $0.phase == .started }).map({ $0.intent.target.track.id?.value }) == ["local_5"],
              session.snapshot.position > 0, session.driverStarts == 1, session.sourceRequests == 0 else {
            throw ProbeError(session.snapshot.error ?? "宿主不可用时本地播放验证失败")
        }
        try await session.shutdown()
        var data = try JSONSerialization.data(withJSONObject: [
            "status": "failed", "hostFault": "hostUnavailable", "localIsolation": true,
            "driverStarts": session.driverStarts, "renderedFrames": session.renderedFrames,
            "sourceRequests": session.sourceRequests, "track": "local_5",
        ])
        data.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: data)
    }

    static func progress(_ session: PlayerSession, to target: Double, index: Int, hardware: Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(12)
        // 设备时钟可先于末块回调到达曲长。只有 advance 驱动的索引变化才表示会话已经交接。
        let untilHandoff = target == session.snapshot.duration
        while session.snapshot.index == index && (untilHandoff || session.snapshot.position < target) {
            guard ContinuousClock.now < deadline, session.snapshot.state == .playing else {
                throw ProbeError("媒体进度未推进")
            }
            let previous = session.snapshot.position
            try await session.advance(frames: 2000)
            if hardware || previous == session.snapshot.position {
                try await Task.sleep(for: .milliseconds(20))
            }
        }
    }

    // C04 两次握手分别固定窗口销毁、重新显示后的采样时点。采集器耗时不计入重开延迟。
    private static func measureReopen(_ panel: PlayerPanel) async throws {
        guard let owner = panel.owner else { throw ProbeError("缺少窗口控制器") }
        var commands = FileHandle.standardInput.bytes.lines.makeAsyncIterator()
        func mark(_ point: String, duration: UInt64? = nil) throws {
            var fields = ["point": point, "pid": String(getpid())]
            if let duration { fields["durationNs"] = String(duration) }
            var data = try JSONEncoder().encode(fields)
            data.append(0x0A)
            try FileHandle.standardOutput.write(contentsOf: data)
        }

        while true {
            let released = { [weak old = panel.view.window] in old == nil }
            guard !released(), panel.session.snapshot.hidden else { throw ProbeError("未隐藏待释放窗口") }
            owner.releaseHiddenWindow()
            let deadline = ContinuousClock.now + .seconds(2)
            while !released(), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            guard released(), panel.view.window == nil else { throw ProbeError("旧窗口未释放") }
            try mark("released")
            guard try await commands.next() == "reopen" else { throw ProbeError("缺少重开指令") }
            let start = DispatchTime.now().uptimeNanoseconds
            owner.show()
            panel.view.window?.displayIfNeeded()
            guard owner.isInteractive, panel.view.window?.isVisible == true, !panel.session.snapshot.hidden,
                  panel.session.snapshot.state == .playing, panel.session.snapshot.index == 3,
                  panel.list.table.numberOfRows == 33335 else { throw ProbeError("重开未恢复列表或播放状态") }
            try mark("reopen", duration: DispatchTime.now().uptimeNanoseconds - start)
            let command = try await commands.next()
            if command == "finish" { return }
            guard command == "hide" else { throw ProbeError("重开测量指令无效") }
            owner.hide()
        }
    }

    public static func run(options: PlayerOptions, session: PlayerSession, panel: PlayerPanel?) async throws -> Data {
        do {
            if options.sourceMode == .xpc {
                // 先登记已握手的对端，导入挂起或后续探针失败也能核对进程退出。
                let pid = try await SourceHostSession.shared.ping()
                try FileHandle.standardError.write(contentsOf: Data("LX_PLAYER_XPC_PID=\(pid)\n".utf8))
            }
            let id = try await session.importSource(options.fixtures.appending(path: "scripts/valid.js"))
            try await session.selectSource(id)
            guard session.selectedSource?.id == id else { throw ProbeError("未选中导入音源") }
        } catch SourceHostError.hostUnavailable where options.sourceMode == .xpc {
            // 真实连接启动失败也要独立验证本地通路，完整探针仍以非零状态退出。
            try await verifyUnavailable(options, session: session)
            throw SourceHostError.hostUnavailable
        }
        try await panel?.refreshSources()
        let model = panel?.list.model ?? PlaylistViewModel()
        if let panel {
            panel.list.search.stringValue = "Track"
            await panel.list.request().value
        } else {
            await model.request(.fiftyThousand, from: options.fixtures, keyword: "Track").value
        }
        if let error = model.failure { throw error }
        guard let adapter = model.result?.fixtureAdapter, adapter.originalCount == 50000,
              adapter.totalCount > 12, adapter.totalCount < 50000, adapter.keyword == "track"
        else { throw ProbeError("五万首样本搜索失败") }
        let expected = ["kg_2", "mg_4", "local_5", "local_17"]
        guard try [1, 2, 3, 12].map({ try adapter.anchor(at: $0)?.id.value }) == expected else {
            throw ProbeError("搜索结果与固定歌单不匹配")
        }

        func start(_ index: Int) async throws {
            if let panel {
                panel.list.table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
                guard model.selectedRow == index else { throw ProbeError("表格选择与播放目标不符") }
                try panel.play(row: index)
            } else {
                try session.play(adapter.playerQueue(localOnly: false), at: index)
            }
            try await ready(index)
        }

        func ready(_ index: Int) async throws {
            await session.waitForPreparation()
            guard session.snapshot.state == .playing, session.snapshot.index == index else {
                throw ProbeError(session.snapshot.error ?? "播放目标错误")
            }
            try await session.advance()
        }

        func preload(_ index: Int) async throws {
            let duration = session.snapshot.duration
            try await session.seek(to: duration - 5)
            guard abs(session.snapshot.position - (duration - 5)) < 0.1 else { throw ProbeError("定位错误") }
            try await progress(session, to: duration - 1.75, index: index, hardware: options.outputUID != nil)
            await session.waitForPreparation()
            guard session.preloadState == .ready else { throw ProbeError("未准备好下一首") }
        }

        try await start(1)
        try await preload(1)
        try session.skip(1)
        try await ready(2)
        try await preload(2)
        try await progress(session, to: session.snapshot.duration, index: 2, hardware: options.outputUID != nil)
        try await ready(3)
        let initialOutput = session.outputDevice
        let generation = session.outputGeneration
        let destination = options.switchOutputUID ?? options.outputUID
        try await session.selectOutput(.device(uid: destination ?? "offline"))
        guard session.snapshot.state == .paused, session.outputGeneration == generation + 1,
              initialOutput == (options.outputUID.map { "uid:" + $0 } ?? "offline"),
              session.outputDevice == (destination.map { "uid:" + $0 } ?? "offline") else {
            throw ProbeError("输出切换或暂停状态异常")
        }
        try await session.setPaused(false)
        guard session.snapshot.state == .playing else { throw ProbeError("切换输出后未恢复播放") }
        panel?.owner?.hide()
        if panel == nil { session.setHidden(true) }
        guard session.snapshot.hidden, panel?.owner?.isVisible != true else { throw ProbeError("隐藏失败") }
        let hidden = DispatchTime.now().uptimeNanoseconds
        let initial = session.snapshot.position
        if options.holdSeconds > 0 {
            let marker = ["point": "hidden", "pid": String(getpid()), "monotonicNs": String(hidden)]
            var data = try JSONEncoder().encode(marker)
            data.append(0x0A)
            try FileHandle.standardError.write(contentsOf: data)
            let deadline = ContinuousClock.now + .seconds(options.holdSeconds)
            while ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(100))
                try await session.advance()
            }
        }
        try await progress(session, to: initial + 0.25, index: 3, hardware: options.outputUID != nil)
        guard session.snapshot.index == 3, session.snapshot.position > initial else { throw ProbeError("隐藏后播放中断") }
        if options.holdSeconds > 0, let panel,
           ProcessInfo.processInfo.environment["LX_NATIVE_PROBE_CONTROL"] == "1" {
            try await measureReopen(panel)
        }
        try await session.setPaused(true)
        let paused = session.snapshot.position
        try await session.advance()
        guard session.snapshot.state == .paused, session.snapshot.position == paused else { throw ProbeError("暂停失效") }
        try await session.setPaused(false)
        let resumed = DispatchTime.now().uptimeNanoseconds
        let requests = session.sourceRequests
        try await session.interruptHostForProbe()
        try await session.advance()
        let afterFault = session.snapshot.position
        try await progress(session, to: afterFault + 0.25, index: 3, hardware: options.outputUID != nil)
        guard session.snapshot.index == 3, session.snapshot.state == .playing,
              session.snapshot.position >= afterFault + 0.25 else {
            throw ProbeError("宿主中断后本地媒体没有继续推进")
        }
        try await start(12)
        try await progress(session, to: 0.5, index: 12, hardware: options.outputUID != nil)
        guard session.sourceRequests == requests, requests == 2, session.snapshot.index == 12,
              session.snapshot.position >= 0.5 else { throw ProbeError("宿主故障影响了本地播放") }

        if options.outputUID == nil {
            guard session.pcmPeak > 0, session.renderedFrames > session.streamFrames, session.streamFrames > 0 else {
                throw ProbeError("未消费有效的本地与在线 PCM 信号")
            }
        }
        try await session.shutdown()
        let events = session.drainEvents()
        let selected = events.filter { $0.phase == .selected }
        let starts = events.filter { $0.phase == .started }
        let counts = Dictionary(grouping: starts, by: { $0.intent.attemptId }).mapValues(\.count)
        guard selected.map({ $0.intent.target.track.id?.value }) == expected,
              selected.map(\.intent) == starts.map(\.intent), counts.count == expected.count,
              counts.values.allSatisfy({ $0 == 1 }), session.driverStarts == expected.count,
              selected[1].intent.preloadId != nil, selected[2].intent.preloadId != nil,
              events.filter({ $0.phase == .ended }).map(\.intent) == [selected[1].intent],
              events.last?.phase == .stopped, !events.contains(where: { $0.phase == .failed })
        else { throw ProbeError("选曲、交接或单次起播校验失败") }
        let report = PlayerReport(loadedRows: adapter.originalCount, matches: adapter.totalCount,
            sourceMode: options.sourceMode.rawValue, transport: options.streamPort == nil ? "memory" : "OnlineStreamPlayer",
            initialOutput: initialOutput, output: session.outputDevice, outputGeneration: session.outputGeneration,
            window: panel != nil, hiddenNs: String(hidden), resumedNs: String(resumed),
            hostPID: session.peerPID, hostFault: session.peerPID == nil ? "unavailable" : "killed",
            sourceRequests: requests, renderedFrames: session.renderedFrames, pcmPeak: session.pcmPeak, streamFrames: session.streamFrames,
            driverStarts: session.driverStarts, startedCounts: counts, events: events)
        return try JSONEncoder().encode(report)
    }
}

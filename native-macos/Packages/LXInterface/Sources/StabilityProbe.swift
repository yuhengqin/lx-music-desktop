import AppKit
import LXAudio
import LXDomain
import LXPlayback
import LXSource

/// 只保存当前播放尝试。迟到的旧起播与同一尝试重复起播都不允许。
struct StabilityEvents {
    private var selected: PlaybackIntent?
    private var started = false
    private var afterEnd = false
    private(set) var selections = 0
    private(set) var starts = 0
    private(set) var ended = 0
    private(set) var handoffs = 0
    private(set) var natural = 0
    private(set) var failed = 0
    private(set) var duplicates = 0
    private(set) var invalid = 0

    mutating func consume(_ events: [PlaybackEvent]) {
        for event in events {
            switch event.phase {
            case .selected:
                if selected != nil || event.intent.target.track.source == .local { invalid += 1 }
                selected = event.intent
                started = false
                selections += 1
            case .started:
                guard !started, selected == event.intent else { duplicates += 1; continue }
                started = true
                starts += 1
                if event.intent.preloadId != nil {
                    handoffs += 1
                    if afterEnd { natural += 1 }
                }
                afterEnd = false
            case .ended, .stopped, .superseded, .cancelled, .failed:
                if selected != event.intent || !started { invalid += 1 }
                if event.phase == .failed { failed += 1 }
                afterEnd = event.phase == .ended
                if afterEnd { ended += 1 }
                selected = nil
            default: break
            }
        }
    }
}

// 交互探针用离线 PCM 模拟 100 ms 节拍。单独记录调度延迟，避免把迟到误报为媒体欠载。
struct InteractionTickTiming {
    private(set) var lateTicks = 0
    private(set) var visibleMax = Duration.zero
    private(set) var hiddenMax = Duration.zero

    mutating func record(_ delay: Duration, hidden: Bool) {
        if hidden { hiddenMax = max(hiddenMax, delay) }
        else { visibleMax = max(visibleMax, delay) }
        if delay > .milliseconds(250) { lateTicks += 1 }
    }
}

@MainActor
public final class StabilityProbe {
    private let config: StabilityOptions
    private let options: PlayerOptions
    private let session: PlayerSession
    private let panel: PlayerPanel?
    private let model: PlaylistViewModel
    private let emit: (Data) throws -> Void
    private var events = StabilityEvents()
    private var peer: Int32?
    private var effectValidationFailures = 0
    private var routeCalls = 0
    private var routeFailures = 0
    private var operations = 0
    private var rounds = 0
    private var searches = 0
    private var switches = 0
    private var visibilityCycles = 0
    private var playlistSwitches = 0
    private var favoritesVisits = 0
    private var stallCount = 0
    private var timing = InteractionTickTiming()
    private var underrunCount = 0
    private var track = 0
    private var start = ContinuousClock.now
    private var checkpointIndex = 1
    private var nextCheckpoint: Int { checkpointIndex * config.checkpoint }
    private let controlled = ProcessInfo.processInfo.environment["LX_C06_CONTROL"] == "1"
    private let energyControl = ProcessInfo.processInfo.environment["LX_C05_CONTROL"] == "1"
    private var energyStopped = false
    private var lastMediaRequests = 0
    private var deviceSeconds = 0.0
    private var declaredSources: [String] = []
    private var libraryHash: String?
    private var libraryCount = 0
    private var scriptHash: String?
    private var trackIDs: [String] = []
    private var elapsed: Double {
        let time = start.duration(to: .now).components
        return Double(time.seconds) + Double(time.attoseconds) / 1e18
    }

    init(_ config: StabilityOptions, options: PlayerOptions, session: PlayerSession, panel: PlayerPanel?,
         emit: @escaping (Data) throws -> Void) {
        self.config = config
        self.options = options
        self.session = session
        self.panel = panel
        model = panel?.list.model ?? PlaylistViewModel()
        self.emit = emit
    }

    public static func run(_ config: StabilityOptions, options: PlayerOptions, session: PlayerSession,
                           panel: PlayerPanel?) async throws {
        try await StabilityProbe(config, options: options, session: session, panel: panel) {
            try FileHandle.standardOutput.write(contentsOf: $0)
        }.execute()
    }

    func execute() async throws {
        var failure: String?
        do {
            if options.sourceMode == .xpc || config.route2 {
                let host = options.sourceMode == .xpc ? SourceHostSession.shared : SourceHostSession.platform
                peer = try await host.pingForProbe(expecting: nil)
            }
            let id = try await session.importSource(config.scriptURL ?? options.fixtures.appending(path: "scripts/valid.js"))
            try await session.selectSource(id)
            guard session.selectedSource?.id == id, session.effectsEnabled == config.effects else {
                throw ContractError.invalidField("音源或音效配置")
            }
            declaredSources = session.selectedSource?.declaredSources.map(\.rawValue) ?? []
            let original = try await query("", count: 50000)
            libraryHash = Data(base64Encoded: original.revision)?.map { String(format: "%02x", $0) }.joined()
            libraryCount = original.originalCount
            switch config.mode {
            case .soak: try await soak(original)
            case .interact: try await interact(original, id: id)
            }
            try session.finishEffectBlock()
            if config.effects && session.effectFrames != session.renderedFrames {
                effectValidationFailures += 1
                throw ContractError.invalidField("音效尾块未完全消费")
            }
            try validate()
            if let peer, options.sourceMode == .xpc {
                _ = try await SourceHostSession.shared.pingForProbe(expecting: peer)
            }
            guard energyStopped || elapsed >= Double(config.duration), session.renderedFrames > 0, session.pcmPeak > 0,
                  session.sourceRequests >= session.driverStarts,
                  !config.route2 || routeCalls > 0 else { throw ContractError.invalidField("长测覆盖不足") }
        } catch { failure = String(describing: error) }

        do {
            try await session.shutdown()
            if failure == nil { try validate() }
            guard session.activeTasks == 0, session.retainedMedia == 0, session.preloadState == .idle else {
                throw ContractError.invalidField("播放任务或媒体未释放")
            }
        } catch { failure = [failure, String(describing: error)].compactMap { $0 }.joined(separator: " / ") }
        if options.sourceMode == .xpc { await SourceHostSession.shared.endProbe() }
        if config.route2 { await SourceHostSession.platform.endProbe() }
        lastMediaRequests = await session.totalMediaRequests()
        try report(final: true, error: failure)
        if let failure { throw ContractError.invalidField(failure) }
    }

    private func query(_ word: String, count: Int? = nil) async throws -> FixturePlaylistAdapter {
        if let panel {
            panel.list.search.stringValue = word
            await panel.list.request().value
        } else {
            await model.request(.fiftyThousand, from: options.fixtures, keyword: word).value
        }
        try Task.checkCancellation()
        if let error = model.failure { throw error }
        guard let list = model.result?.fixtureAdapter, list.originalCount == 50000,
              count == nil || list.totalCount == count, list.keyword == word.lowercased() else {
            throw ContractError.invalidField("歌单或搜索结果数量")
        }
        operations += 1
        if !word.isEmpty { searches += 1 }
        return list
    }

    private func sdk() async throws {
        guard config.route2 else { return }
        routeCalls += 1
        do {
            guard let peer, try await session.invokeSDKRoute2(inputJSON: Route2Sample.input, peer: peer)
                .elementsEqual(Route2Sample.expected.utf8) else { throw ContractError.invalidField("tx 搜索结果") }
            operations += 1
        } catch {
            routeFailures += 1
            throw error
        }
    }

    private func ready(_ index: Int) async throws {
        await session.waitForPreparation()
        guard session.snapshot.state == .playing, session.snapshot.index == index, session.snapshot.duration == 180 else {
            throw ContractError.invalidField(session.snapshot.error ?? "起播目标或时长")
        }
        // 从已起播的请求取证，避免把尚未接管的预载或磁盘上的脚本当成实际负载。
        if config.mode == .soak, config.scriptURL != nil {
            guard let request = session.currentRequest, let id = request.target.track.id,
                  trackIDs.count == index, scriptHash == nil || scriptHash == request.scriptRevision else {
                throw ContractError.invalidField("连续播放的音源版本或队列位置不符")
            }
            scriptHash = request.scriptRevision
            trackIDs.append(id.value)
        }
        track = index
        operations += 1
        events.consume(session.drainEvents())
    }

    private func soak(_ list: FixturePlaylistAdapter) async throws {
        try await sdk()
        let allowed = session.selectedSource.map { Set($0.declaredSources).subtracting([.local]) }
        let sources = allowed?.isEmpty == false ? allowed : nil
        try session.play(list.playerQueue(localOnly: false, onlineLoop: true, sources: sources), at: 0)
        try await ready(0)
        start = .now
        let hardware = options.outputUID != nil
        var lastPosition = 0.0
        var lastProgress = start
        var announced = false
        // 硬件以设备时钟为准。离线首帧已由驱动消费，每次只读到当前节拍对应的帧。
        for tick in 1...(config.duration * 10) {
            let due = start + .milliseconds(tick * 100)
            try await Task.sleep(until: due, tolerance: .milliseconds(2), clock: .continuous)
            if hardware {
                try await session.advance()
                let changed = session.snapshot.state == .loading
                if changed {
                    guard session.streamFrames == (track + 1) * 180 * 8000 else {
                        throw ContractError.invalidField("硬件自然接管时在线 PCM 帧数不符")
                    }
                    try await ready(track + 1)
                }
                let position = session.snapshot.position
                guard position.isFinite, position >= 0, changed || position >= lastPosition,
                      lastProgress.duration(to: .now) < .seconds(3), events.natural == track else {
                    stallCount += 1
                    throw ContractError.invalidField("硬件时钟回退、停滞或自然接管失败")
                }
                if changed || position > lastPosition { lastProgress = .now }
                lastPosition = position
                deviceSeconds = Double(track * 180) + position
            } else {
                guard ContinuousClock.now < due + .seconds(1) else { throw ContractError.invalidField("播放节拍中断") }
                let target = tick * 800
                try await advance(target - session.renderedFrames)
                if session.snapshot.state == .loading { try await ready(track + 1) }
                guard (target...target + 1).contains(session.renderedFrames) else {
                    throw ContractError.invalidField("连续 PCM 节拍中断")
                }
            }
            guard session.snapshot.state == .playing, session.preloadState != .failed else {
                throw ContractError.invalidField("连续 PCM 或预载中断")
            }
            if tick.isMultiple(of: 300) { try await sdk() }
            if energyControl {
                if !announced && session.streamFrames > 0 && session.snapshot.position > 0 {
                    if let panel {
                        panel.owner?.hide()
                        guard session.snapshot.hidden, panel.owner?.isVisible != true else {
                            throw ContractError.invalidField("隐藏主窗口失败")
                        }
                    }
                    lastMediaRequests = await session.totalMediaRequests()
                    try report(final: false, error: nil, progress: true)
                    announced = true
                }
                if try await energyStopRequested() {
                    energyStopped = true
                    return
                }
            }
            try await checkpoint()
        }
    }

    // C05 的计量窗口由父进程按单调时钟截取。确认停止后仍执行完整校验和 shutdown。
    private func energyStopRequested() async throws -> Bool {
        var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
        let result = poll(&input, 1, 0)
        if result == 0 || (result < 0 && errno == EINTR) { return false }
        var byte: UInt8 = 0
        guard result == 1, read(STDIN_FILENO, &byte, 1) == 1, byte == 1 || byte == 2 else {
            throw ContractError.invalidField("C05 计量控制管道中断")
        }
        if byte == 1 { return true }
        events.consume(session.drainEvents())
        let sample: [String: Any] = ["kind": "counts", "pid": getpid(), "sourceRequests": session.sourceRequests,
                                     "mediaRequests": await session.totalMediaRequests(), "completedTracks": events.ended]
        var line = try JSONSerialization.data(withJSONObject: sample)
        line.append(10)
        try emit(line)
        return false
    }

    private func switchPlaylist(_ original: FixturePlaylistAdapter) async throws {
        panel?.list.picker.selectItem(at: FixtureList.favorites.rawValue)
        if let panel {
            panel.list.search.stringValue = ""
            await panel.list.request().value
            guard panel.list.table.numberOfRows == 0 else { throw ContractError.invalidField("收藏单视图") }
        } else {
            await model.request(.favorites, from: options.fixtures, keyword: "").value
        }
        if let error = model.failure { throw error }
        guard let other = model.result?.fixtureAdapter, other.listId.value == "love", other.totalCount == 0 else {
            throw ContractError.invalidField("收藏单")
        }
        favoritesVisits += 1
        panel?.list.picker.selectItem(at: FixtureList.fiftyThousand.rawValue)
        // 恢复本轮已建搜索索引的快照，避免循环切换时反复申请五万首索引。
        await model.submit(.fiftyThousand) { try PlaylistResult(original, keyword: "", fixtureLoadMs: 0) }.value
        try Task.checkCancellation()
        if let error = model.failure { throw error }
        guard let restored = model.result?.fixtureAdapter, restored.listId == original.listId, restored.totalCount == 50000,
              restored.revision == original.revision, panel == nil || panel?.list.table.numberOfRows == 50000 else {
            throw ContractError.invalidField("恢复五万首歌单")
        }
        playlistSwitches += 1
        operations += 2
    }

    private func interact(_ original: FixturePlaylistAdapter, id: String) async throws {
        if let panel { panel.list.picker.addItem(withTitle: FixtureList.favorites.title) }
        start = .now
        repeat {
            if let panel {
                guard let window = panel.view.window, window.isVisible, window.makeFirstResponder(panel.list.search)
                else { throw ContractError.invalidField("搜索窗口不可操作") }
            }
            try await Task.sleep(for: .milliseconds(180))
            // 和 C02 一样，用 4567 预热，逐词核验 4568 至 4587 的首个命中。
            for index in 4567...4587 {
                let row = try original.member(at: index)
                let word = String(row.name.prefix { $0 != "(" }).trimmingCharacters(in: .whitespaces)
                let result = try await query(word)
                guard result.totalCount > 0, try result.anchor(at: 0) == original.anchor(at: index),
                      panel == nil || panel?.list.table.numberOfRows == result.totalCount else {
                    throw ContractError.invalidField("连续换词后的锚点")
                }
            }
            let restored = try await query("", count: 50000)
            if let panel {
                panel.view.window?.makeFirstResponder(panel.list.table)
                panel.list.table.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
                try panel.play(row: 1)
            } else {
                model.select(1)
                try session.play(restored.playerQueue(localOnly: false), at: 1)
            }
            try await ready(1)
            try await sdk()
            // 首轮按计划时长决定是否覆盖预载，不让首次查询的调度开销悄悄跳过它。
            // 后续只在剩余时间充足时再预载，尾轮仍完成切歌、隐藏、恢复和换源。
            let preload = rounds == 0 ? config.duration > 5 : Double(config.duration) - elapsed > 5
            if preload {
                try await session.seek(to: 175)
                operations += 1
                try await playTicks(35)
                await session.waitForPreparation()
                guard session.preloadState == .ready else { throw ContractError.invalidField("手动切歌预载") }
            } else { try await playTicks(2) }
            try session.finishEffectBlock()
            let previous = events.handoffs
            try session.skip(1)
            try await ready(2)
            guard try session.snapshot.title == restored.member(at: 2).name,
                  !preload || events.handoffs == previous + 1 else { throw ContractError.invalidField("手动接管目标") }
            try await switchPlaylist(restored)
            panel?.owner?.hide()
            if panel == nil { session.setHidden(true) }
            let before = session.renderedFrames
            let remaining = max(1, Int(ceil((Double(config.duration) - elapsed) * 10)))
            try await playTicks(min(5, remaining))
            guard session.snapshot.hidden, panel?.owner?.isVisible != true, session.renderedFrames > before else {
                throw ContractError.invalidField("隐藏播放")
            }
            panel?.owner?.show()
            if panel == nil { session.setHidden(false) }
            guard !session.snapshot.hidden, panel == nil || panel?.owner?.isVisible == true else { throw ContractError.invalidField("恢复窗口") }
            operations += 2
            visibilityCycles += 1
            try session.finishEffectBlock()
            try await session.selectSource(nil)
            guard session.selectedSource == nil, session.snapshot.state == .idle else {
                throw ContractError.invalidField("音源卸载")
            }
            try await session.selectSource(id)
            guard session.selectedSource?.id == id else { throw ContractError.invalidField("音源重选") }
            operations += 2
            switches += 1
            rounds += 1
            try await checkpoint()
        } while elapsed < Double(config.duration)
    }

    private func advance(_ frames: Int) async throws {
        let rendered = session.renderedFrames, streamed = session.streamFrames
        try await session.advance(frames: frames)
        let output = session.renderedFrames - rendered, input = session.streamFrames - streamed
        if output == 0 || input == 0 { stallCount += 1 }
        if output < frames || input < frames { underrunCount += 1 }
        guard output == frames, input == frames else { throw ContractError.invalidField("播放节拍帧数不足") }
    }

    private func playTicks(_ count: Int) async throws {
        let origin = ContinuousClock.now
        for tick in 1...count {
            let target = origin + .milliseconds(tick * 100)
            try await Task.sleep(until: target, tolerance: .milliseconds(2), clock: .continuous)
            timing.record(target.duration(to: .now), hidden: session.snapshot.hidden)
            try await advance(800)
            guard session.snapshot.state == .playing else { throw ContractError.invalidField("交互播放中断") }
            try await checkpoint()
        }
    }

    private func checkpoint() async throws {
        guard nextCheckpoint <= config.duration, elapsed >= Double(nextCheckpoint) else { return }
        if let peer {
            let host = options.sourceMode == .xpc ? SourceHostSession.shared : SourceHostSession.platform
            _ = try await host.pingForProbe(expecting: peer)
        }
        try validate()
        lastMediaRequests = await session.totalMediaRequests()
        try report(final: false, error: nil)
        checkpointIndex += 1
    }

    private func validate() throws {
        events.consume(session.drainEvents())
        if config.effects && (session.effectFrames == 0 || !session.effectDeltaRMS.isFinite ||
            session.effectDeltaRMS <= 0 || !(0..<session.effectBlockSize).contains(session.renderedFrames - session.effectFrames)) {
            effectValidationFailures += 1
            throw ContractError.invalidField("音效帧数或差值")
        }
        guard events.duplicates == 0, events.failed == 0, events.invalid == 0,
              events.selections == events.starts, events.starts == session.driverStarts,
              events.ended == events.natural, session.renderedFrames == session.streamFrames,
              session.effectFailures == 0
        else { throw ContractError.invalidField("播放事件、预载接管或音效差值") }
    }

    private func report(final: Bool, error: String?, progress: Bool = false) throws {
        events.consume(session.drainEvents())
        var data: [String: Any] = [
            "kind": final ? "final" : "checkpoint", "monotonicSec": elapsed, "pid": getpid(),
            "mode": config.mode.rawValue, "window": panel != nil, "sourceMode": options.sourceMode.rawValue,
            "transport": options.streamPort == nil ? "memory" : "OnlineStreamPlayer", "hostPID": peer as Any,
            "trackIndex": track, "completedTracks": events.ended, "naturalHandoffs": events.natural,
            "selectedCount": events.selections, "startedCount": events.starts, "endedCount": events.ended,
            "failedCount": events.failed, "handoffCount": events.handoffs, "duplicateStartCount": events.duplicates,
            "driverStarts": session.driverStarts, "sourceRequests": session.sourceRequests,
            "mediaRequests": lastMediaRequests,
            "directNetworkAudio": session.directNetworkAudio,
            "declaredSources": declaredSources,
            "renderedFrames": session.renderedFrames, "streamFrames": session.streamFrames,
            "duplicateStarts": events.duplicates, "failedEvents": events.failed, "invalidEvents": events.invalid,
            "activeTasks": session.activeTasks, "preloadTasks": session.preloadTasks,
            "retainedMedia": session.retainedMedia, "operations": operations, "rounds": rounds, "searches": searches,
            "playlistSwitches": playlistSwitches, "stallCount": stallCount + timing.lateTicks, "underrunCount": underrunCount,
            "sourceSwitches": switches, "visibilityCycles": visibilityCycles, "validationFailures": error == nil ? 0 : 1,
            "effectsEnabled": session.effectsEnabled, "effectFrames": session.effectFrames,
            "effectNonZeroDelta": session.effectDeltaRMS > 0, "effectDeltaRMS": session.effectDeltaRMS,
            "effectFailures": session.effectFailures + effectValidationFailures, "route2Enabled": config.route2,
            "route2Calls": routeCalls, "route2Failures": routeFailures,
            "exceptionCount": error == nil ? 0 : 1, "pcmPeak": session.pcmPeak,
            "retainedPreloads": session.preloadState == .ready ? 1 : 0,
            "status": error == nil ? "ok" : "failed", "error": error as Any,
        ]
        if config.mode == .interact {
            data["lateTicks"] = timing.lateTicks
            data["visibleMaxDelayMs"] = timing.visibleMax / .milliseconds(1)
            data["hiddenMaxDelayMs"] = timing.hiddenMax / .milliseconds(1)
        }
        if let scriptHash {
            data["libraryHash"] = libraryHash
            data["libraryCount"] = libraryCount
            data["scriptHash"] = scriptHash
            data["trackIDs"] = trackIDs
        }
        data["output"] = session.outputDevice
        if options.outputUID != nil { data["deviceSeconds"] = deviceSeconds }
        data["favoritesVisits"] = favoritesVisits
        if energyControl {
            data["hidden"] = session.snapshot.hidden
            data["energyStopped"] = energyStopped
            if let uid = options.outputUID, error == nil {
                data["defaultOutput"] = try CoreAudioBackend.outputDevices().contains { $0.uid == uid && $0.isSystemDefault }
            }
        }
        if progress {
            data["kind"] = "progress"
            data["position"] = session.snapshot.position
        } else if !final {
            data["checkpointIndex"] = checkpointIndex
            data["scheduledSec"] = nextCheckpoint
        }
        var line = try JSONSerialization.data(withJSONObject: data, options: .sortedKeys)
        line.append(10)
        try emit(line)
        // 最后一个整点先保留在播媒体供采样，再清理并测 final。其余检查点无需阻塞播放。
        if controlled && error == nil && (final || nextCheckpoint == config.duration) {
            var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
            var byte: UInt8 = 0
            guard poll(&input, 1, 35_000) == 1, read(STDIN_FILENO, &byte, 1) == 1, byte == 1
            else { throw ContractError.invalidField("末次采样没有收到确认") }
        }
    }
}

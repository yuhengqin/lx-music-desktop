import Foundation
import LXAudio
import LXDomain

/// 保留点击时的顺序快照，只为当前曲与相邻候选构造完整发行。
@MainActor
public struct PlayerQueue {
    let count: Int
    let track: (Int) throws -> PlayerTrack

    public init(count: Int, track: @escaping (Int) throws -> PlayerTrack) {
        self.count = count
        self.track = track
    }

    func item(_ index: Int) throws -> PlayerTrack? {
        guard index >= 0, index < count else { return nil }
        return try track(index)
    }
}

public struct PlayerSnapshot: Sendable {
    public enum State: String, Sendable { case idle, loading, playing, paused, failed }
    public fileprivate(set) var state: State = .idle
    public fileprivate(set) var index: Int?
    public fileprivate(set) var title = ""
    public fileprivate(set) var position = 0.0
    public fileprivate(set) var duration = 0.0
    public fileprivate(set) var hidden = false
    public fileprivate(set) var error: String?
}

@MainActor
public final class PlayerSession {
    private let source: PlayerSource
    private let audio: PlayerAudio
    private let handoff: PreloadHandoffCoordinator
    private var queue: PlayerQueue?
    private var next: PlayerTrack?
    private var closed = false
    private var editingSource = false
    private var controlling = false
    private var ticking = false
    private var revision = 0
    public private(set) var snapshot = PlayerSnapshot()
    public var selectedSource: PlayerSourceChoice? { source.selected }
    package var currentRequest: SourceRequest? { handoff.current?.request }
    public var outputGeneration: UInt64 { audio.switchGeneration }
    public var outputDevice: String { audio.outputDevice }
    public var preloadState: HandoffState { handoff.preloadState }
    public var pcmPeak: Int { audio.peak }
    public var renderedFrames: Int { audio.renderedFrames }
    public var streamFrames: Int { audio.streamFrames }
    public var driverStarts: Int { audio.starts }
    public var sourceRequests: Int { source.requests }
    public var directNetworkAudio: Bool { audio.directNetworkAudio }
    public func totalMediaRequests() async -> Int { await audio.totalMediaRequests() }
    public var effectsEnabled: Bool { audio.effects != nil }
    public var effectFrames: Int { audio.effects?.frames ?? 0 }
    public var effectDeltaRMS: Double { audio.effects?.rms ?? 0 }
    public var effectFailures: Int { audio.effects?.failures ?? 0 }
    package var effectBlockSize: Int { PlayerEffects.sourceBlockSize }
    package var activeTasks: Int { handoff.activeTaskCount + audio.retiringCount }
    package var preloadTasks: Int { handoff.preloadTaskCount }
    package var retainedMedia: Int { audio.mediaCount }
    public var peerPID: Int32? { source.peerPID }

    public convenience init(directory: URL, clip: URL, sourceMode: PlayerSourceMode = .xpc,
                output: PlayerOutput = .hardware(.init()), streamPort: Int? = nil,
                effectsEnabled: Bool = false, rangeStream: Bool = false) throws {
        try self.init(directory: directory, clip: clip, sourceMode: sourceMode, output: output,
                      streamPort: streamPort, effectsEnabled: effectsEnabled, rangeStream: rangeStream,
                      usesCustomDevice: false, makeStream: OnlineStreamPlayer.init)
    }

    init(directory: URL, clip: URL, sourceMode: PlayerSourceMode, output: PlayerOutput,
         streamPort: Int?, effectsEnabled: Bool = false, rangeStream: Bool = false,
         usesCustomDevice: Bool = true, editor: (any PlayerSourceEditing)? = nil,
         makeDevice: @escaping PlayerAudio.MakeDevice = PlayerAudio.physicalDevice,
         makeStream: @escaping () -> OnlineStreamPlayer) throws {
        if effectsEnabled, case .hardware = output { throw SoundEffectError.invalidParameter("仅限离线 PCM") }
        source = PlayerSource(directory: directory, mode: sourceMode, editor: editor)
        audio = PlayerAudio(source: source, clip: clip, output: output, port: streamPort,
                            effectsEnabled: effectsEnabled, rangeStream: rangeStream,
                            usesCustomDevice: usesCustomDevice,
                            makeDevice: makeDevice, makeStream: makeStream)
        let initial = try PlaybackSourceSession(scriptId: "local", scriptVersion: nil, scriptRevision: "local",
                                                generation: 0, accountScope: "validation")
        handoff = try PreloadHandoffCoordinator(driver: audio, source: initial) {
            PlaybackTime(unixMs: UInt64(Date().timeIntervalSince1970 * 1000),
                         monotonicNs: DispatchTime.now().uptimeNanoseconds)
        }
    }

    public func sources() async throws -> [PlayerSourceChoice] { try await source.choices() }

    public func importSource(_ url: URL) async throws -> String {
        guard !closed, !editingSource else { throw SourceErrorCode.superseded }
        editingSource = true
        defer { editingSource = false }
        return try await source.add(url)
    }

    public func selectSource(_ id: String?) async throws {
        guard !closed, !editingSource else { throw SourceErrorCode.superseded }
        editingSource = true
        defer { editingSource = false }
        // 旧的在线队列依赖即将卸载的脚本。本地曲在宿主等待期间仍可控制，但须先废弃依赖旧音源的预载。
        if let current = handoff.current, current.intent.target.track.source == .local, current.state == .playing {
            next = nil
            try handoff.updateQueue(version: handoff.queueVersion + 1, next: nil, attemptId: current.intent.attemptId)
        } else {
            // 失败或已撤销的播放槽已经释放，不再持有队列更新权。
            stop()
        }
        let ticket = revision
        let session = try await source.select(id) { !self.closed && self.revision == ticket }
        guard !closed, revision == ticket else { throw CancellationError() }
        if queue != nil { stop() }
        try handoff.updateSource(session)
    }

    package func invokeSDKRoute2(inputJSON: String, peer: Int32) async throws -> Data {
        guard !closed else { throw SourceErrorCode.superseded }
        return try await source.invokeSDKRoute2(inputJSON: inputJSON, peer: peer)
    }

    public func interruptHostForProbe() async throws { try await source.interruptForProbe() }

    public func play(_ list: PlayerQueue, at index: Int) throws {
        guard !closed, let item = try list.item(index) else { throw SourceErrorCode.superseded }
        let candidate = try list.item(index + 1)
        stop()
        queue = list
        try handoff.updateQueue(version: handoff.queueVersion + 1, next: nil, attemptId: nil)
        try select(item, at: index, next: candidate)
    }

    public func skip(_ direction: Int) throws {
        guard direction == 1 || direction == -1, let queue, let current = snapshot.index,
              let item = try queue.item(current + direction) else { return }
        try select(item, at: current + direction, next: queue.item(current + direction + 1))
    }

    private func select(_ item: PlayerTrack, at index: Int, next candidate: PlayerTrack?,
                        ending token: PlaybackCursor? = nil) throws {
        let intent: PlaybackIntent
        if let token {
            guard let selected = try handoff.naturalEnd(token) else { throw SourceErrorCode.superseded }
            intent = selected
        } else {
            intent = try handoff.play(item.target)
        }
        revision += 1
        audio.tracks = [item.target: item]
        if let candidate { audio.tracks[candidate.target] = candidate }
        next = candidate
        snapshot = PlayerSnapshot(state: .loading, index: index, title: item.title, hidden: snapshot.hidden)
        try handoff.updateQueue(version: handoff.queueVersion, next: candidate?.target, attemptId: intent.attemptId)
    }

    public func setHidden(_ hidden: Bool) { snapshot.hidden = hidden }

    public func waitForPreparation() async {
        await handoff.waitForPreparation()
        refresh()
    }

    private func refresh() {
        guard snapshot.state == .loading, let resource = handoff.current else { return }
        switch resource.state {
        case .playing:
            snapshot.state = .playing
            if let duration = audio.duration(resource.request.requestId) { snapshot.duration = duration }
        case .failed, .expired, .cancelled, .superseded:
            snapshot.state = .failed
            snapshot.error = resource.failure?.message ?? "播放请求已取消"
        default: break
        }
    }

    public func drainEvents() -> [PlaybackEvent] {
        handoff.drainEvents()
    }

    /// 物理输出读取播放器时钟并等待分块播放的末块回调。离线验证只按消费的 PCM 帧推进，不靠 sleep 猜测曲尾。
    public func advance(frames: Int = 800) async throws {
        refresh()
        guard frames > 0, !ticking, !controlling, snapshot.state == .playing,
              let cursor = handoff.cursor, let current = handoff.current else { return }
        ticking = true
        defer { ticking = false }
        let ticket = revision
        do {
            let reading = try await audio.advance(current, frames: frames)
            guard ticket == revision, cursor == handoff.cursor else { return }
            snapshot.position = reading.position
            snapshot.duration = reading.duration
            try handoff.progress(cursor, position: reading.position, duration: reading.duration)
            if reading.ended { try finishTrack(cursor) }
        } catch let deviceError as AudioDeviceError where [
            .disconnected, .routeChanged, .sleeping, .requiresReselection, .notReady
        ].contains(deviceError) {
            guard ticket == revision, cursor == handoff.cursor else { return }
            // 可恢复的设备中断保留当前媒体、游标与播放进度，等待重连或手动切设备后继续。
            await audio.pause(current.request.requestId)
            guard ticket == revision, cursor == handoff.cursor else { return }
            handoff.outputDeviceChanged()
            snapshot.state = .paused
            snapshot.error = deviceError.localizedDescription
            handoff.transport(cursor, paused: true)
            return
        } catch {
            guard ticket == revision, cursor == handoff.cursor else { return }
            handoff.playbackFailed(cursor, error: error)
            snapshot.state = .failed
            snapshot.error = handoff.current?.failure?.message
            throw error
        }
    }

    private func finishTrack(_ cursor: PlaybackCursor) throws {
        if let next, let index = snapshot.index {
            try select(next, at: index + 1, next: queue?.item(index + 2), ending: cursor)
        } else {
            _ = try handoff.naturalEnd(cursor)
            stop()
        }
    }

    public func seek(to seconds: Double) async throws {
        guard !controlling, let cursor = handoff.cursor, let current = handoff.current else {
            throw LocalAudioError.invalidSeek
        }
        controlling = true
        defer { controlling = false }
        revision += 1
        let id = current.request.requestId
        // 设备可能已播放完最后一块，而会话仍在等下一次轮询。回拖应遵从会话的播放意图。
        let restart = snapshot.state == .playing && audio.deviceReachedEnd(id)
        let actual = try await audio.seek(id, to: seconds)
        if restart { try await audio.resume(id) }
        guard handoff.seek(cursor, to: actual, duration: snapshot.duration) != nil else {
            throw SourceErrorCode.superseded
        }
        snapshot.position = actual
    }

    public func setPaused(_ paused: Bool) async throws {
        guard !controlling, let cursor = handoff.cursor, let current = handoff.current,
              snapshot.state == (paused ? .playing : .paused) else { return }
        controlling = true
        defer { controlling = false }
        revision += 1
        let id = current.request.requestId
        if paused {
            await audio.pause(id)
        } else if audio.deviceReachedEnd(id) {
            // 保留用户的暂停，直到明确恢复时才接管下一首或结束队列。
            try finishTrack(cursor)
            return
        } else {
            try await audio.resume(id)
        }
        guard cursor == handoff.cursor else { throw SourceErrorCode.superseded }
        snapshot.state = paused ? .paused : .playing
        if !paused { snapshot.error = nil }
        handoff.transport(cursor, paused: paused)
    }

    public func selectOutput(_ selection: AudioDeviceSelection) async throws {
        guard !closed, !controlling else { throw AudioDeviceError.notReady }
        refresh()
        if snapshot.state == .playing { try await setPaused(true) }
        controlling = true
        defer { controlling = false }
        revision += 1
        handoff.outputDeviceChanged()
        try await audio.select(selection, current: handoff.current?.request.requestId)
        refresh()
    }

    package func finishEffectBlock() throws {
        if let id = handoff.current?.request.requestId { try audio.finishEffectBlock(id) }
    }

    public func stop() {
        revision += 1
        handoff.stop()
        next = nil
        queue = nil
        audio.tracks.removeAll()
        snapshot = PlayerSnapshot(hidden: snapshot.hidden)
    }

    public func shutdown() async throws {
        guard !closed else { return }
        closed = true
        stop()
        await handoff.waitForPreparation()
        await audio.shutdown()
        try await source.shutdown()
    }
}

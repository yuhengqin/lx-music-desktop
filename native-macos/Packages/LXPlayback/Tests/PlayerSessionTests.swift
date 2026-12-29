import Foundation
import LXAudio
import LXDomain
@testable import LXPlayback
import Testing

private func sampleClip() throws -> URL {
    let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".wav")
    var wav = Data("RIFF".utf8)
    let size = 20 * 8000 * 2
    func number(_ n: Int) {
        withUnsafeBytes(of: UInt32(n).littleEndian) { wav.append(contentsOf: $0) }
    }
    number(size + 36)
    wav.append(contentsOf: "WAVEfmt ".utf8)
    number(16)
    number(65537)
    number(8000)
    number(16000)
    number(16 << 16 | 2)
    wav.append(contentsOf: "data".utf8)
    number(size)
    wav.append(Data(repeating: 1, count: size))
    try wav.write(to: file, options: .withoutOverwriting)
    return file
}

@MainActor
private func list(_ ids: [String], online: Set<String> = []) -> PlayerQueue {
    PlayerQueue(count: ids.count) { index in
        let id = ids[index]
        let remote = online.contains(id)
        let platform = remote ? "kw" : "local"
        let json = #"{"id":"\#(id)","source":"\#(platform)","meta":{"songId":"\#(id)"}}"#
        return try PlayerTrack(title: id, music: LegacyJSON(Data(json.utf8)), quality: remote ? .k128 : nil)
    }
}

@Test("快速替换与同曲重选只启动最终目标，每次尝试只启动一次")
@MainActor
func sessionSupersession() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, output: .offline)
    let queue = list(["A", "B", "C"])
    try session.play(queue, at: 0)
    try session.skip(1)
    try session.skip(1)
    await session.waitForPreparation()
    try await session.advance()
    try await session.setPaused(true)
    try await session.setPaused(true)
    try await session.setPaused(false)
    try await session.setPaused(false)
    try session.play(queue, at: 2)
    await session.waitForPreparation()
    try await session.shutdown()
    let events = session.drainEvents()
    let starts = events.filter { $0.phase == .started }
    #expect(starts.map { $0.intent.target.track.id?.value } == ["C", "C"])
    #expect(Set(starts.map(\.intent.attemptId)).count == 2)
    #expect(events.filter { $0.phase == .resumed }.count == 1)
    #expect(session.driverStarts == 2)
    #expect(session.sourceRequests == 0)
    #expect(session.drainEvents().isEmpty)
    #expect(throws: SourceErrorCode.superseded) { try session.play(queue, at: 0) }
}

@Test("真实合成文件预载后回拖作废，手动与自然交接不重复起播")
@MainActor
func sessionHandoff() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, output: .offline)
    try session.play(list(["A", "B", "C"]), at: 0)
    await session.waitForPreparation()
    try await session.advance(frames: 88000)
    await session.waitForPreparation()
    #expect(session.preloadState == .ready)
    try await session.seek(to: 1)
    #expect(session.preloadState == .idle)
    try await session.advance(frames: 80000)
    await session.waitForPreparation()
    try session.skip(1)
    await session.waitForPreparation()
    session.setHidden(true)
    try await session.advance(frames: 88000)
    await session.waitForPreparation()
    #expect(session.snapshot.hidden && session.snapshot.position == 11.000125)
    try await session.setPaused(true)
    try await session.advance(frames: 90000)
    #expect(session.snapshot.position == 11.000125)
    try await session.setPaused(false)
    try await session.advance(frames: 90000)
    await session.waitForPreparation()
    try await session.advance(frames: 160000)
    #expect(session.snapshot.state == .idle)
    let events = session.drainEvents()
    let starts = events.filter { $0.phase == .started }
    #expect(starts.map { $0.intent.target.track.id?.value } == ["A", "B", "C"])
    #expect(starts.compactMap(\.intent.preloadId).count == 2)
    #expect(events.filter { $0.phase == .ended }.count == 2)
    #expect(session.driverStarts == 3)
    try await session.shutdown()
}

@Test("音源会话不可用时在线失败，同队列的本地播放仍可起播和定位")
@MainActor
func unavailableSource() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, output: .offline)
    try session.play(list(["A", "B"], online: ["A"]), at: 0)
    await session.waitForPreparation()
    #expect(session.snapshot.state == .failed)
    #expect(session.drainEvents().last?.failure?.reason == .sourceResolveFailed)
    try session.skip(1)
    await session.waitForPreparation()
    try await session.advance()
    try await session.seek(to: 9)
    try await session.advance()
    #expect(session.snapshot.state == .playing && session.snapshot.position > 9)
    #expect(session.driverStarts == 1)
    try await session.shutdown()
}

@Test("旧设备哈希和失效选择均阻止起播，只有重新明确选择后才恢复")
@MainActor
func deviceBlock() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let legacy = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file,
                                   output: .hardware(.init(mediaDeviceId: "old-hash")))
    try legacy.play(list(["A"]), at: 0)
    await legacy.waitForPreparation()
    #expect(legacy.outputDevice == "requiresReselection")
    #expect(legacy.drainEvents().last?.failure?.reason == .deviceUnavailable)
    #expect(legacy.driverStarts == 0)
    try await legacy.shutdown()
    let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, output: .offline)
    await #expect(throws: AudioDeviceError.disconnected) { try await session.selectOutput(.device(uid: "gone")) }
    try session.play(list(["A"]), at: 0)
    await session.waitForPreparation()
    #expect(session.driverStarts == 0)
    #expect(session.drainEvents().last?.failure?.reason == .deviceUnavailable)
    try await session.selectOutput(.device(uid: "offline"))
    try await session.selectSource(nil)
    #expect(session.snapshot.state == .idle)
    try session.play(list(["A"]), at: 0)
    await session.waitForPreparation()
    #expect(session.driverStarts == 1)
    try await session.shutdown()
}

@MainActor
private final class SuspendedHost: PlayerSourceEditing {
    let entered = Signal()
    let reply = Signal()
    private(set) var disabled = false

    func importFile(_ url: URL) async throws -> String {
        entered.send()
        await reply.wait()
        return "imported"
    }

    func activate(_ id: String) async throws -> (PlayerSourceChoice, PlaybackSourceSession) {
        entered.send()
        await reply.wait()
        return (.init(id: id, name: "测试"), try session(1))
    }

    func disable() async throws { disabled = true }
}

@Test("XPC 导入或启用挂起期间，本地播放、暂停、恢复、停止和重选独立完成", arguments: [true, false])
@MainActor
func suspendedSource(importing: Bool) async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let host = SuspendedHost()
    let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .xpc,
        output: .offline, streamPort: nil, editor: host, makeStream: OnlineStreamPlayer.init)
    let queue = list(["A", "B"])
    try player.play(queue, at: 0)
    await player.waitForPreparation()
    let pending = Task {
        if importing { _ = try await player.importSource(file) }
        else { try await player.selectSource("test") }
    }
    await host.entered.wait()
    defer { host.reply.send() }
    #expect(player.snapshot.state == .playing)
    try await player.setPaused(true)
    #expect(player.snapshot.state == .paused)
    try await player.setPaused(false)
    #expect(player.snapshot.state == .playing)
    try player.play(queue, at: 0)
    await player.waitForPreparation()
    #expect(player.snapshot.state == .playing)
    try await player.setPaused(true)
    #expect(player.snapshot.state == .paused)
    try await player.setPaused(false)
    try await player.advance()
    #expect(player.snapshot.state == .playing && player.snapshot.position > 0)
    player.stop()
    #expect(player.snapshot.state == .idle)
    try player.play(queue, at: 1)
    host.reply.send()
    if importing { try await pending.value }
    else { await #expect(throws: CancellationError.self) { try await pending.value } }
    await player.waitForPreparation()
    #expect(host.disabled == !importing)
    #expect(player.selectedSource == nil)
    #expect(player.snapshot.title == "B" && player.snapshot.state == .playing)
    #expect(player.driverStarts == 3 && player.sourceRequests == 0)
    try await player.shutdown()
}

@MainActor
private final class ControlledDevice: PlayerDevice {
    var selection: AudioDeviceSelection?
    var readyGeneration: UInt64? = 1
    var deviceState: AudioDeviceState = .idle
    var currentTime: Double? = 0
    var pending: Gate?
    var playing = false
    var stopped = false
    var directStreamEnded = false
    var awaitingFilePlayback = false
    var starts: [AudioDeviceSelection] = []
    var selections: [AudioDeviceSelection] = []
    var startFailure: AudioDeviceError?

    init(_ preference: AudioOutputPreference) { selection = preference.selection }
    func prepare() async throws {}
    func select(_ selection: AudioDeviceSelection) async throws {
        selections.append(selection)
        #expect(!playing)
        guard case .device(let uid) = selection, ["A", "B"].contains(uid) else {
            throw AudioDeviceError.disconnected
        }
        readyGeneration = (readyGeneration ?? 0) + 1
        deviceState = .idle
        self.selection = selection
    }
    func startPlayback(validate: () throws -> Void) async throws -> UInt64 {
        try validate()
        if directStreamEnded { throw OnlinePlaybackError.interrupted }
        if let startFailure { throw startFailure }
        let generation = try #require(readyGeneration)
        starts.append(try #require(selection))
        try await pending?.pause()
        // 模拟忽略取消、迟到返回的设备。
        playing = true
        return generation
    }
    func pause() { playing = false }
    func stop() { pause(); stopped = true }
    func seek(to seconds: Double) async throws -> Double {
        directStreamEnded = false
        currentTime = seconds
        return seconds
    }
}

@Test("本地或网络设备已播完、会话尚未轮询时，恢复只交接一次，回拖遵循暂停状态",
      arguments: ["resume", "last", "seek", "pausedSeek"], [false, true])
@MainActor
func controlsBeforeEndPoll(_ action: String, network: Bool) async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    var devices: [ControlledDevice] = []
    let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .memory,
        output: .hardware(.init()), streamPort: nil, makeDevice: { _, preference in
            let device = ControlledDevice(preference)
            devices.append(device)
            return device
        }, makeStream: OnlineStreamPlayer.init)
    try player.play(list(action == "last" ? ["one"] : ["one", "two"]), at: 0)
    await player.waitForPreparation()
    let first = try #require(devices.first)
    first.currentTime = 19.95
    try await player.advance()
    await player.waitForPreparation()
    first.currentTime = 20
    if !network {
        first.awaitingFilePlayback = true
        try await player.advance()
        try #require(player.snapshot.index == 0 && !first.stopped)
        first.awaitingFilePlayback = false
    }
    first.playing = false
    first.directStreamEnded = network
    if action != "seek" {
        try await player.setPaused(true)
        #expect(player.snapshot.state == .paused && player.snapshot.index == 0)
    }
    if action == "resume" || action == "last" {
        try await player.setPaused(false)
        await player.waitForPreparation()
        if action == "last" {
            #expect(player.snapshot.state == .idle && player.driverStarts == 1)
        } else {
            #expect(player.snapshot.index == 1 && player.snapshot.state == .playing)
            #expect(player.driverStarts == 2)
        }
        let events = player.drainEvents()
        #expect(events.filter { $0.phase == .ended }.count == 1)
    } else {
        try await player.seek(to: 0.25)
        if action == "pausedSeek" {
            #expect(player.snapshot.state == .paused && !first.playing)
            try await player.setPaused(false)
        }
        #expect(first.playing && player.snapshot.state == .playing)
        #expect(player.snapshot.index == 0 && player.snapshot.position == 0.25)
        #expect(player.driverStarts == 1 && player.preloadState == .idle)
        #expect(!player.drainEvents().contains { $0.phase == .ended })
    }
    try await player.shutdown()
}

@Test("设备 A 切换到 B 后保持暂停、淘汰旧预载，失效选择禁止扬声器回退")
@MainActor
func twoOutputDevices() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    var devices: [ControlledDevice] = []
    let a = AudioDeviceSelection.device(uid: "A")
    let b = AudioDeviceSelection.device(uid: "B")
    let gone = AudioDeviceSelection.device(uid: "gone")
    let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .memory,
        output: .hardware(.init(selection: a)), streamPort: nil, makeDevice: { _, preference in
            let device = ControlledDevice(preference)
            devices.append(device)
            return device
        }, makeStream: OnlineStreamPlayer.init)
    try player.play(list(["one", "two"]), at: 0)
    await player.waitForPreparation()
    let current = try #require(devices.first)
    #expect(current.playing && current.starts == [a])
    #expect(player.outputDevice == "uid:A")
    let before = player.outputGeneration
    current.currentTime = 12
    try await player.advance()
    await player.waitForPreparation()
    #expect(player.preloadState == .ready)
    try #require(devices.count == 2)
    try await player.selectOutput(b)
    #expect(player.outputGeneration == before + 1)
    #expect(player.outputDevice == "uid:B" && current.selection == b)
    #expect(player.snapshot.state == .paused && !current.playing)
    #expect(player.preloadState == .idle && devices[1].stopped)
    try await player.setPaused(false)
    #expect(player.snapshot.state == .playing && current.playing)
    #expect(current.starts == [a, b] && player.driverStarts == 1)
    await #expect(throws: AudioDeviceError.disconnected) { try await player.selectOutput(gone) }
    await #expect(throws: AudioDeviceError.disconnected) { try await player.setPaused(false) }
    #expect(player.snapshot.state == .paused && !current.playing)
    #expect(player.outputDevice == "uid:gone" && player.outputGeneration == before + 2)
    #expect(current.selections == [b, gone] && current.starts == [a, b])
    try player.skip(1)
    await player.waitForPreparation()
    #expect(player.snapshot.state == .failed && devices.count == 2)
    #expect(player.driverStarts == 1)
    try await player.shutdown()
}

@Test("恢复期间停止或重选，迟到的设备不能复活旧媒体", arguments: [true, false])
@MainActor
func supersededResume(reselect: Bool) async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    var devices: [ControlledDevice] = []
    let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .memory,
        output: .hardware(.init(selection: .device(uid: "A"))), streamPort: nil, makeDevice: { _, preference in
            let device = ControlledDevice(preference)
            devices.append(device)
            return device
        }, makeStream: OnlineStreamPlayer.init)
    try player.play(list(["one", "two"]), at: 0)
    await player.waitForPreparation()
    let first = try #require(devices.first)
    try await player.setPaused(true)
    let pending = Gate(.binding, respondsToCancellation: false)
    first.pending = pending
    let resume = Task { try await player.setPaused(false) }
    await pending.entered.wait()
    if reselect { try player.skip(1) }
    else { player.stop() }
    pending.resume.send()
    await #expect(throws: SourceErrorCode.superseded) { try await resume.value }
    await player.waitForPreparation()
    #expect(first.stopped && !first.playing)
    #expect(player.snapshot.state == (reselect ? .playing : .idle))
    #expect(!player.drainEvents().contains { $0.phase == .resumed })
    try await player.shutdown()
}

@Test("物理驱动返回时过期，立即暂停并保留业务错误")
@MainActor
func deviceStartDeadline() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let preference = AudioOutputPreference(selection: .device(uid: "A"))
    let device = ControlledDevice(preference)
    let source = PlayerSource(directory: file.deletingLastPathComponent(), mode: .memory)
    let driver = PlayerAudio(source: source, clip: file, output: .hardware(preference), port: nil,
                             makeDevice: { _, _ in device }, makeStream: OnlineStreamPlayer.init)
    let track = try list(["one"]).track(0)
    let request = try session().request(for: track.target)
    let intent = try PlaybackIntent(attemptId: "one", target: track.target, queueVersion: 0,
                                    outputDevice: driver.outputDevice, preloadId: nil)
    try await driver.buffer(driver.resolve(request), intent: intent)
    let gate = Gate(.binding, respondsToCancellation: false)
    device.pending = gate
    let pending = Task {
        try await driver.start(requestId: request.requestId, generation: 0) {
            if device.playing { throw OnlinePlaybackError.expiredAddress }
        }
    }
    await gate.entered.wait()
    gate.resume.send()
    await #expect(throws: OnlinePlaybackError.expiredAddress) { try await pending.value }
    #expect(!device.playing && driver.starts == 0)
    driver.cancel(requestId: request.requestId)
}

@Test("C06 默认直通与十段音效均消费真实 PCM，跨块、定位和尾块有界")
@MainActor
func c06PlayerEffects() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    for enabled in [false, true] {
        let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file,
                                        output: .offline, effectsEnabled: enabled)
        try session.play(list(["A"]), at: 0)
        await session.waitForPreparation()
        try await session.advance(frames: 799)
        try session.finishEffectBlock()
        try await session.seek(to: 19.9)
        try await session.advance()
        #expect(session.renderedFrames == 1600)
        #expect(session.effectFrames == (enabled ? 1600 : 0))
        #expect(session.effectDeltaRMS.isFinite && (session.effectDeltaRMS > 0) == enabled)
        #expect(session.effectFailures == 0)
        #expect(session.pcmPeak > 0 && session.pcmPeak < 32768)
        if !enabled { #expect(session.pcmPeak == 257) }
        try await session.shutdown()
        #expect(session.activeTasks == 0 && session.retainedMedia == 0)
    }
    let stats = PlayerEffectMetrics()
    let renderer = try stats.makeRenderer()
    #expect(throws: LocalAudioError.invalidPCM) { try renderer.consume(Data([1]), last: true) }
    #expect(stats.failures == 1 && stats.frames == 0)
}

@Test("C06 不满一块的唯一峰值在刷新后立即计入播放统计")
@MainActor
func c06EffectTailPeak() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    let session = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file,
                                    output: .offline, effectsEnabled: true)
    try session.play(list(["A"]), at: 0)
    await session.waitForPreparation()
    try await session.advance(frames: session.effectBlockSize - 2)
    #expect(session.pcmPeak == 0 && session.effectFrames == 0)
    try session.finishEffectBlock()
    #expect(session.pcmPeak > 0 && session.effectFrames == session.effectBlockSize - 1)
    try await session.shutdown()
}

@Test("B03 指定设备断开后进入暂停并保留进度，重连后可从原进度继续且不静默回退")
@MainActor
func deviceDisconnectAndReconnectResumesProgress() async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    var devices: [ControlledDevice] = []
    let a = AudioDeviceSelection.device(uid: "A")
    let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .memory,
        output: .hardware(.init(selection: a)), streamPort: nil, makeDevice: { _, preference in
            let device = ControlledDevice(preference)
            devices.append(device)
            return device
        }, makeStream: OnlineStreamPlayer.init)
    try player.play(list(["one", "two"]), at: 0)
    await player.waitForPreparation()
    let current = try #require(devices.first)
    current.currentTime = 5.0
    try await player.advance()
    #expect(player.snapshot.state == .playing && player.snapshot.position == 5.0)
    #expect(player.driverStarts == 1)

    // 模拟设备 A 断开：进入暂停而非失败，保留原进度 5.0 秒和设备选择
    current.readyGeneration = nil
    current.deviceState = .disconnectedPendingReconnect(uid: "A")
    current.startFailure = .disconnected
    try await player.advance()
    #expect(player.snapshot.state == .paused)
    #expect(player.snapshot.position == 5.0)
    #expect(player.outputDevice == "uid:A")
    #expect(player.snapshot.error == AudioDeviceError.disconnected.localizedDescription)

    // 断开期间恢复播放必须拒绝且不回退默认扬声器
    await #expect(throws: AudioDeviceError.disconnected) { try await player.setPaused(false) }
    #expect(player.snapshot.state == .paused && player.snapshot.position == 5.0)
    #expect(player.outputDevice == "uid:A")

    // 模拟设备 A 重连：不自动起播，手动恢复后从 5.0 秒继续推进且无 failed 事件
    current.startFailure = nil
    current.readyGeneration = 2
    current.deviceState = .idle
    #expect(player.snapshot.state == .paused)
    try await player.setPaused(false)
    #expect(player.snapshot.state == .playing && player.snapshot.error == nil)
    #expect(player.driverStarts == 1)
    current.currentTime = 6.2
    try await player.advance()
    #expect(player.snapshot.state == .playing && player.snapshot.position == 6.2)
    #expect(!player.drainEvents().contains { $0.phase == .failed })
    try await player.shutdown()
}

@Test("AVPlayer 与本地分块 PCM 真机曲尾暂停恢复、回拖和正常交接",
      .enabled(if: ProcessInfo.processInfo.environment["LX_AUDIO_DEVICE"] == "1"), .serialized, arguments: [false, true])
@MainActor
func localDeviceEndBeforePoll(_ pcm: Bool) async throws {
    let file = try sampleClip()
    defer { try? FileManager.default.removeItem(at: file) }
    var silent = try Data(contentsOf: file)
    silent.resetBytes(in: 44..<silent.count)
    try silent.write(to: file)
    for action in ["resume", "seek", "normal"] {
        var devices = [LocalPlayer]()
        let player = try PlayerSession(directory: file.deletingLastPathComponent(), clip: file, sourceMode: .memory,
            output: .hardware(.init()), streamPort: nil, makeDevice: { audio, preference in
                let device = pcm ? LocalPlayer(pcmFile: audio, output: preference) : LocalPlayer(audio, output: preference)
                devices.append(device)
                return device
            }, makeStream: OnlineStreamPlayer.init)
        try player.play(list(["one", "two"]), at: 0)
        await player.waitForPreparation()
        let first = try #require(devices.first)
        try await player.seek(to: 15.6)
        let deadline = ContinuousClock.now + .seconds(9)
        while (first.currentTime ?? 0) < 19.8 && ContinuousClock.now < deadline {
            try await player.advance()
            try await Task.sleep(for: .milliseconds(50))
        }
        await player.waitForPreparation()
        try #require(player.preloadState == .ready)
        let candidate = try #require(devices.dropFirst().first)
        #expect(candidate.readyGeneration != nil)
        #expect(candidate.currentTime == 0 && player.driverStarts == 1)
        while ((first.currentTime ?? 0) < 20 || first.isFilePlaying == true) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        // 媒体时钟可短暂越过曲长，和播放器使用同一个终点条件。
        let finalTime = try #require(first.currentTime)
        try #require(finalTime.isFinite && finalTime >= 20 && first.isFilePlaying != true)
        try #require(player.snapshot.index == 0)
        if action == "resume" {
            try await player.setPaused(true)
            try await player.setPaused(false)
        } else if action == "seek" {
            try await player.seek(to: 12)
        } else {
            try await player.advance()
        }
        await player.waitForPreparation()
        try await player.advance()
        #expect(player.snapshot.state == .playing)
        if action == "seek" {
            #expect(player.snapshot.index == 0 && player.snapshot.position > 12 && player.driverStarts == 1)
        } else {
            #expect(player.snapshot.index == 1 && player.driverStarts == 2)
        }
        try await player.shutdown()
    }
}

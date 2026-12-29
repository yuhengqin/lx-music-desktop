import CoreAudio
import Foundation
import LXAudio
import LXDomain

public enum PlayerOutput: Sendable {
    case offline
    case hardware(AudioOutputPreference)
}

@MainActor
protocol PlayerDevice: AnyObject {
    var selection: AudioDeviceSelection? { get }
    var readyGeneration: UInt64? { get }
    var deviceState: AudioDeviceState { get }
    var currentTime: Double? { get }
    func prepare() async throws
    func select(_ selection: AudioDeviceSelection) async throws
    func startPlayback(validate: () throws -> Void) async throws -> UInt64
    func pause()
    func stop()
    func seek(to seconds: Double) async throws -> Double
    func checkFailure() throws
    var directStreamFrames: Int? { get }
    var directStreamPeak: Int? { get }
    var directStreamEnded: Bool { get }
    var awaitingFilePlayback: Bool { get }
}

extension PlayerDevice {
    func checkFailure() throws {}
    var directStreamFrames: Int? { nil }
    var directStreamPeak: Int? { nil }
    var directStreamEnded: Bool { false }
    var awaitingFilePlayback: Bool { false }
}

extension OnlineAudioDevicePlayer: PlayerDevice {
    var selection: AudioDeviceSelection? { devices.preference.selection }
    var deviceState: AudioDeviceState { devices.state }
    var readyGeneration: UInt64? {
        guard case .ready = devices.state else { return nil }
        return devices.switchGeneration
    }
    var directStreamFrames: Int? { consumedFrames }
    var directStreamPeak: Int? { peakInt16 }
    var directStreamEnded: Bool { reachedEOF }

    func select(_ selection: AudioDeviceSelection) async throws {
        try await devices.select(selection)
    }

    func startPlayback(validate: () throws -> Void) async throws -> UInt64 {
        let generation = try await devices.prepareForPlayback()
        guard case .ready(let binding) = devices.state else { throw AudioDeviceError.notReady }
        try await play(beforeStart: validate)
        do {
            try validate()
            let before = currentTime ?? 0
            do {
                try await devices.waitForIO(generation: generation, timeout: .seconds(2)) {
                    var stamp = AudioTimeStamp()
                    guard AudioDeviceGetCurrentTime(binding.device.id, &stamp) == noErr,
                          stamp.mFlags.contains(.sampleTimeValid), stamp.mSampleTime.isFinite,
                          let current = currentTime, current > before else { return nil }
                    return Int64(exactly: stamp.mSampleTime.rounded(.down))
                }
            } catch {
                throw devices.playbackFailed(error, generation: generation)
            }
            try devices.start(generation: generation, beforePlay: validate) {}
            try checkFailure()
            return generation
        } catch {
            pause()
            throw error
        }
    }
}

extension LocalPlayer: PlayerDevice {
    var awaitingFilePlayback: Bool { isFilePlaying == true }
    var selection: AudioDeviceSelection? { devices.preference.selection }
    var deviceState: AudioDeviceState { devices.state }
    var readyGeneration: UInt64? {
        guard case .ready = devices.state else { return nil }
        return devices.switchGeneration
    }

    func select(_ selection: AudioDeviceSelection) async throws {
        try await devices.select(selection)
    }

    func startPlayback(validate: () throws -> Void) async throws -> UInt64 {
        let generation = try await devices.prepareForPlayback()
        guard case .ready(let binding) = devices.state else { throw AudioDeviceError.notReady }
        // 业务校验同步紧贴实际起播之前执行，避免异步空窗误播已过期资源。
        try await play(beforeStart: validate)
        do {
            try validate()
            let before = currentTime ?? 0
            do {
                try await devices.waitForIO(generation: generation, timeout: .seconds(2)) {
                    var stamp = AudioTimeStamp()
                    guard AudioDeviceGetCurrentTime(binding.device.id, &stamp) == noErr,
                          stamp.mFlags.contains(.sampleTimeValid), stamp.mSampleTime.isFinite,
                          let current = currentTime, current > before else { return nil }
                    return Int64(exactly: stamp.mSampleTime.rounded(.down))
                }
            } catch {
                throw devices.playbackFailed(error, generation: generation)
            }
            try devices.start(generation: generation, beforePlay: validate) {}
            try checkFailure()
            return generation
        } catch {
            pause()
            throw error
        }
    }
}

@MainActor
private final class PlayerMedia {
    let online: Bool
    let local: (any PlayerDevice)?
    let stream: OnlineStreamPlayer?
    let pcm: Data?
    let frames: Int
    let directNetwork: Bool
    var effects: PlayerEffects?
    var frame = 0
    // 长测硬件时钟与已核对的在线 PCM 分开计数，短读后从原字节位置继续。
    var hardwareConsumed: Int?
    var reportedDirectFrames = 0
    var revision = 0
    var route: UInt64?
    var started = false
    var duration: Double { Double(frames) / 8000 }
    var position: Double {
        if hardwareConsumed != nil && !directNetwork { return Double(frame) / 8000 }
        return local?.currentTime ?? Double(frame) / 8000
    }
    var lastProgress = ContinuousClock.now
    var lastTime: Double = 0
    var peak = 0

    init(local: (any PlayerDevice)?, pcm: Data?, frames: Int? = nil, online: Bool,
         stream: OnlineStreamPlayer?, directNetwork: Bool = false) {
        self.online = online
        self.stream = stream
        self.pcm = pcm
        self.frames = frames ?? max(0, ((pcm?.count ?? 44) - 44) / 2)
        self.local = local
        self.directNetwork = directNetwork
    }

    func play(validate: () throws -> Void) async throws {
        if let local {
            let generation = try await local.startPlayback(validate: validate)
            try validate()
            guard local.readyGeneration == generation else { throw AudioDeviceError.routeChanged }
            route = generation
            lastProgress = .now
        } else {
            try validate()
        }
        started = true
    }

    func advance(frames count: Int) async throws -> Int {
        if let local {
            guard let route, route == local.readyGeneration else {
                switch local.deviceState {
                case .disconnectedPendingReconnect: throw AudioDeviceError.disconnected
                case .sleeping: throw AudioDeviceError.sleeping
                case .requiresReselection: throw AudioDeviceError.requiresReselection
                case .failed(let error): throw error
                default: throw AudioDeviceError.routeChanged
                }
            }
            try local.checkFailure()
            guard let current = local.currentTime, current.isFinite else { throw AudioDeviceError.noIOCycle }
            if current != lastTime { lastTime = current; lastProgress = .now }
            guard lastProgress.duration(to: .now) < .seconds(3) else { throw AudioDeviceError.noIOCycle }
            if directNetwork {
                let consumed = local.directStreamFrames ?? 0
                let delta = max(0, consumed - reportedDirectFrames)
                reportedDirectFrames = max(reportedDirectFrames, consumed)
                frame = local.directStreamEnded ? frames : min(frames, Int((min(duration, current) * 8000).rounded()))
                if let directPeak = local.directStreamPeak { peak = max(peak, directPeak) }
                return delta
            }
            if hardwareConsumed == nil {
                frame = min(frames, Int(current * 8000))
                return 0
            }
            guard current >= 0 else { throw AudioDeviceError.noIOCycle }
            frame = Int((min(duration, current) * 8000).rounded())
        }
        guard let pcm else { return 0 }
        let cursor = hardwareConsumed ?? frame
        let take = hardwareConsumed == nil ? min(count, frames - frame) : frame - cursor
        guard take > 0 else { return 0 }
        let offset = 44 + cursor * 2
        let expected = pcm[offset..<(offset + take * 2)]
        let block: Data
        if let stream {
            let token = revision
            block = try await stream.render(maxFrames: take)
            try Task.checkCancellation()
            guard token == revision else { throw CancellationError() }
            if block.isEmpty {
                if await stream.state == .ended { throw OnlinePlaybackError.interrupted }
                return 0
            }
            guard block.elementsEqual(expected.prefix(block.count)) else { throw OnlinePlaybackError.invalidWAV }
        } else {
            block = Data(expected)
        }
        guard block.count <= expected.count else { throw OnlinePlaybackError.invalidWAV }
        if let effects {
            try effects.consume(block, last: frame + block.count / 2 == frames)
            peak = max(peak, Int(effects.peak * 32768))
        } else {
            block.withUnsafeBytes { bytes in
                for sample in bytes.bindMemory(to: Int16.self) {
                    peak = max(peak, abs(Int(Int16(littleEndian: sample))))
                }
            }
        }
        if hardwareConsumed != nil { hardwareConsumed = cursor + block.count / 2 }
        else { frame += block.count / 2 }
        return block.count / 2
    }
}

/// 每个交接请求独占播放器。受控流只识别固定样本地址，不把任意脚本 URL 转发到回环服务。
@MainActor
final class PlayerAudio: PlaybackHandoffDriver {
    let source: PlayerSource
    private let clip: URL
    private let port: Int?
    typealias MakeDevice = @MainActor (LocalAudio, AudioOutputPreference) throws -> any PlayerDevice
    private let makeDevice: MakeDevice
    private let makeStream: () -> OnlineStreamPlayer
    let effects: PlayerEffectMetrics?
    private let rangeStream: Bool
    private let usesCustomDevice: Bool
    var retiringCount: Int { retiring.count }
    var mediaCount: Int { media.count }
    private var output: PlayerOutput
    private var media: [String: PlayerMedia] = [:]
    private var retiring: [String: Task<Void, Never>] = [:]
    private var retiringStreams: [String: OnlineStreamPlayer] = [:]
    private var blocked: AudioDeviceError?
    private(set) var switchGeneration: UInt64 = 0
    private(set) var renderedFrames = 0
    private(set) var streamFrames = 0
    private(set) var starts = 0
    private(set) var peak = 0
    private(set) var directNetworkAudio = false
    private var completedMediaRequests = 0

    func duration(_ id: String) -> Double? { media[id]?.duration }
    var tracks: [ReleaseIdentity: PlayerTrack] = [:]

    func totalMediaRequests() async -> Int {
        // 首次 await 前同步拍快照并按对象标识去重，避免跨 actor 挂起期间发生漏计或重复计数。
        let base = completedMediaRequests
        var seen = Set<ObjectIdentifier>()
        var streams: [OnlineStreamPlayer] = []
        for item in media.values {
            if let stream = item.stream, seen.insert(ObjectIdentifier(stream)).inserted {
                streams.append(stream)
            }
        }
        for stream in retiringStreams.values {
            if seen.insert(ObjectIdentifier(stream)).inserted {
                streams.append(stream)
            }
        }
        var total = base
        for stream in streams {
            total += await stream.metrics.mediaRequests
        }
        return total
    }

    init(source: PlayerSource, clip: URL, output: PlayerOutput, port: Int?,
         effectsEnabled: Bool = false, rangeStream: Bool = false,
         usesCustomDevice: Bool = true,
         makeDevice: @escaping MakeDevice, makeStream: @escaping () -> OnlineStreamPlayer) {
        effects = effectsEnabled ? PlayerEffectMetrics() : nil
        self.rangeStream = rangeStream
        self.usesCustomDevice = usesCustomDevice
        self.source = source
        self.clip = clip
        self.output = output
        self.port = port
        self.makeDevice = makeDevice
        self.makeStream = makeStream
    }

    static func physicalDevice(_ audio: LocalAudio, _ preference: AudioOutputPreference) throws -> any PlayerDevice {
        if case .device(let uid) = preference.selection {
            guard try CoreAudioBackend.outputDevices().contains(where: { $0.uid == uid }) else {
                throw AudioDeviceError.disconnected
            }
        }
        return LocalPlayer(pcmFile: audio, output: preference)
    }

    var outputDevice: String {
        switch output {
        case .offline: "offline"
        case .hardware(let preference):
            switch preference.selection {
            case .systemDefault: "default"
            case .device(let uid): "uid:" + uid
            case nil: "requiresReselection"
            }
        }
    }

    func resolve(_ request: SourceRequest) async throws -> SourceResult {
        // B04 的结果信封仅接受 HTTP(S)。本地标识绝不交给下载器，实际路径只取自受控夹具。
        if request.target.track.source == .local {
            return try SourceResult(request: request, outcome: .musicUrl(url: "https://local.invalid/clip"), expiresAt: nil)
        }
        guard let track = tracks[request.target] else { throw SourceErrorCode.superseded }
        return try await source.resolve(request, music: track.music)
    }

    private static func read(_ url: URL) async throws -> (LocalAudio, Data) {
        let data = try PlayerFiles.read(url, limit: 2_880_044)
        let audio = try LocalAudio(url)
        // 冻结信号为 8 kHz 单声道小端 PCM16，帧位置与 HTTP 字节偏移按此换算。
        guard data.count > 44, data.count <= 2_880_044, data.count.isMultiple(of: 2),
              data[12..<16].elementsEqual("fmt ".utf8), data[36..<40].elementsEqual("data".utf8),
              data[16..<36].elementsEqual([16,0,0,0,1,0,1,0,64,31,0,0,128,62,0,0,2,0,16,0]),
              data.withUnsafeBytes({ $0.loadUnaligned(fromByteOffset: 40, as: UInt32.self) }) == data.count - 44
        else { throw OnlinePlaybackError.invalidWAV }
        return (audio, data)
    }

    func buffer(_ result: SourceResult, intent: PlaybackIntent) async throws {
        if let blocked { throw blocked }
        if case .hardware(let preference) = output, preference.selection == nil {
            throw AudioDeviceError.requiresReselection
        }
        let id = result.request.requestId
        let online = intent.target.track.source != .local
        if online {
            guard case .musicUrl(let url) = result.outcome, let song = intent.target.songId,
                  url == PlayerSource.address(song) else { throw OnlinePlaybackError.invalidSource }
        }
        if online, let port, case .hardware(let preference) = output, !usesCustomDevice {
            // 硬件输出直接消费网络 PCM，避免播放本地副本时误报在线流已起播。
            if case .device(let uid) = preference.selection {
                guard try CoreAudioBackend.outputDevices().contains(where: { $0.uid == uid }) else {
                    throw AudioDeviceError.disconnected
                }
            }
            try Task.checkCancellation()
            let stream = makeStream()
            let placeholder = PlayerMedia(local: nil, pcm: nil, frames: 0, online: true,
                                          stream: stream, directNetwork: true)
            // 在发起网络下载前先登记媒体，确保等待期间取消或异常都能经 cancel(requestId:) 完整回收并统计请求数。
            media[id] = placeholder
            do {
                var options = OnlinePlaybackOptions()
                options.proxy = try .init(host: "127.0.0.1", port: port)
                options.timeoutMs = 8000
                options.startWithRange = rangeStream
                let fixture = try SourceResult(request: result.request,
                    outcome: .musicUrl(url: "http://media.example.invalid/media.wav"), expiresAt: result.expiresAt)
                await stream.select(intent, primary: result.request, options: options) { _ in fixture }
                guard !Task.isCancelled, media[id] === placeholder else { throw CancellationError() }
                let deadline = ContinuousClock.now + .seconds(10)
                while await stream.state != .ready {
                    guard !Task.isCancelled, media[id] === placeholder else { throw CancellationError() }
                    if let error = await stream.failure { throw error }
                    guard ContinuousClock.now < deadline else { throw OnlinePlaybackError.interrupted }
                    try await Task.sleep(for: .milliseconds(10))
                }
                if rangeStream {
                    guard await stream.metrics.rangeRequests == 1 else { throw OnlinePlaybackError.invalidRange }
                }
                guard await stream.sampleRate == 8000, await stream.channels == 1,
                      let totalFrames = await stream.totalFrames, totalFrames > 0 else {
                    throw OnlinePlaybackError.invalidWAV
                }
                guard !Task.isCancelled, media[id] === placeholder else { throw CancellationError() }
                let device = try OnlineAudioDevicePlayer(stream: stream, sampleRate: 8000, channels: 1,
                                                         totalFrames: totalFrames, output: preference)
                try device.prepare()
                guard !Task.isCancelled, media[id] === placeholder else { throw CancellationError() }
                directNetworkAudio = true
                media[id] = PlayerMedia(local: device, pcm: nil, frames: totalFrames, online: true,
                                        stream: stream, directNetwork: true)
                return
            } catch {
                if media[id] === placeholder { cancel(requestId: id) }
                throw error
            }
        }
        let (audio, data) = try await Self.read(clip)
        try Task.checkCancellation()
        let local: (any PlayerDevice)?
        switch output {
        case .hardware(let preference): local = try makeDevice(audio, preference)
        case .offline: local = nil
        }
        let stream = online && port != nil ? makeStream() : nil
        let item = PlayerMedia(local: local, pcm: data, online: online, stream: stream)
        if rangeStream && local != nil && online { item.hardwareConsumed = 0 }
        item.effects = try effects?.makeRenderer()
        media[id] = item
        if let stream, let port {
            var options = OnlinePlaybackOptions()
            options.proxy = try .init(host: "127.0.0.1", port: port)
            options.timeoutMs = 8000
            options.startWithRange = rangeStream
            let fixture = try SourceResult(request: result.request,
                outcome: .musicUrl(url: "http://media.example.invalid/media.wav"), expiresAt: result.expiresAt)
            await stream.select(intent, primary: result.request, options: options) { _ in fixture }
            if Task.isCancelled {
                await stream.cancelAndWait()
                throw CancellationError()
            }
            let deadline = ContinuousClock.now + .seconds(10)
            while await stream.state != .ready {
                if let error = await stream.failure { throw error }
                guard ContinuousClock.now < deadline else { throw OnlinePlaybackError.interrupted }
                try await Task.sleep(for: .milliseconds(10))
            }
            if rangeStream {
                guard await stream.metrics.rangeRequests == 1 else { throw OnlinePlaybackError.invalidRange }
            }
            guard await stream.sampleRate == 8000, await stream.channels == 1 else { throw OnlinePlaybackError.invalidWAV }
            // 原探针保留整曲校验。长测由设备时钟逐块核对同一夹具的 Range 流。
            if item.local != nil && !rangeStream {
                await stream.waitForDownload()
                try Task.checkCancellation()
                if let error = await stream.failure { throw error }
                guard await stream.bufferedFrames == item.frames else { throw OnlinePlaybackError.invalidWAV }
            }
        }
        try Task.checkCancellation()
        if intent.preloadId != nil, let player = item.local as? LocalPlayer {
            try await player.prepareStandby()
        } else {
            try await item.local?.prepare()
        }
    }

    func prepareForPlayback() async throws -> UInt64 {
        if let blocked { throw blocked }
        if case .hardware(let preference) = output, preference.selection == nil {
            throw AudioDeviceError.requiresReselection
        }
        return switchGeneration
    }

    func start(requestId: String, generation: UInt64, validateBeforeStart: () throws -> Void) async throws {
        guard generation == switchGeneration, let item = media[requestId], !item.started else {
            throw SourceErrorCode.superseded
        }
        if !rangeStream, !item.directNetwork, item.local != nil, let stream = item.stream, let pcm = item.pcm {
            // render 会产生 B02 起播事件，预载只能下载，接管后才允许消费。
            try validateBeforeStart()
            guard try await stream.render(maxFrames: item.frames).elementsEqual(pcm.dropFirst(44))
            else { throw OnlinePlaybackError.invalidWAV }
            try Task.checkCancellation()
        }
        func validate() throws {
            try checkOwnership(item, id: requestId, generation: generation)
            try validateBeforeStart()
        }
        do {
            try await item.play(validate: validate)
            // 离线模式至少消费一个完整采样再确认起播。
            let count = item.local == nil ? try await item.advance(frames: 1) : 0
            try validate()
            guard item.local != nil || count == 1 else { throw OnlinePlaybackError.interrupted }
            record(item, count: count)
            starts += 1
        } catch {
            item.local?.pause()
            throw error
        }
    }

    private func checkOwnership(_ item: PlayerMedia, id: String, generation: UInt64) throws {
        try Task.checkCancellation()
        guard media[id] === item, generation == switchGeneration else { throw SourceErrorCode.superseded }
        if let blocked { throw blocked }
        if let local = item.local {
            guard case .hardware(let preference) = output, local.selection == preference.selection else {
                throw AudioDeviceError.routeChanged
            }
        }
    }

    func finishEffectBlock(_ id: String) throws {
        guard let item = media[id], let effects = item.effects else { return }
        try effects.consume(Data(), last: true)
        item.peak = max(item.peak, Int(effects.peak * 32768))
        peak = max(peak, item.peak)
    }

    func cancel(requestId: String) {
        guard let item = media.removeValue(forKey: requestId) else { return }
        item.local?.stop()
        if let stream = item.stream {
            retiringStreams[requestId] = stream
            retiring[requestId] = Task { [weak self] in
                // 必须先等待生产任务彻底退出，再读取最终 mediaRequests 并从 retiringStreams 移除。
                await stream.cancelAndWait()
                let count = await stream.metrics.mediaRequests
                self?.completedMediaRequests += count
                self?.retiringStreams[requestId] = nil
                self?.retiring[requestId] = nil
            }
        }
    }

    func shutdown() async {
        for task in Array(retiring.values) { await task.value }
    }

    func select(_ selection: AudioDeviceSelection, current id: String?) async throws {
        switchGeneration += 1
        let token = switchGeneration
        blocked = .notReady
        if case .offline = output {
            guard selection == .device(uid: "offline") else {
                blocked = .disconnected
                throw AudioDeviceError.disconnected
            }
            blocked = nil
            return
        }
        output = .hardware(.init(selection: selection))
        do {
            let player: any PlayerDevice
            if let id, let current = media[id]?.local {
                player = current
            } else {
                try PlayerFiles.checkFile(clip)
                player = try makeDevice(LocalAudio(clip), .init(selection: selection))
            }
            try await player.select(selection)
            guard player.selection == selection else { throw AudioDeviceError.routeChanged }
            guard switchGeneration == token else { throw CancellationError() }
            blocked = nil
        } catch {
            if switchGeneration == token { blocked = error as? AudioDeviceError ?? .notReady }
            throw error
        }
    }

    func deviceReachedEnd(_ id: String) -> Bool {
        guard let item = media[id], let device = item.local else { return false }
        // 网络和本地分块播放的时钟均可能先于末块回调到顶。AVPlayer 只检查时间。
        if item.directNetwork || device.directStreamEnded { return device.directStreamEnded }
        guard !device.awaitingFilePlayback, let time = device.currentTime, time.isFinite else { return false }
        return item.duration > 0 && time >= item.duration
    }

    func pause(_ id: String) async {
        guard let item = media[id] else { return }
        item.local?.pause()
        await item.stream?.pause()
    }

    func resume(_ id: String) async throws {
        guard let item = media[id] else { throw CancellationError() }
        let generation = switchGeneration
        func validate() throws {
            try checkOwnership(item, id: id, generation: generation)
        }
        try validate()
        do {
            if item.local != nil { try await item.play(validate: validate) }
            await item.stream?.resume()
            try validate()
            if let local = item.local, local.readyGeneration != item.route { throw AudioDeviceError.routeChanged }
        } catch {
            item.local?.pause()
            throw error
        }
    }

    func seek(_ id: String, to seconds: Double) async throws -> Double {
        guard let item = media[id], seconds.isFinite, seconds >= 0, seconds < item.duration else {
            throw LocalAudioError.invalidSeek
        }
        if let local = item.local {
            let actual = try await local.seek(to: seconds)
            item.lastProgress = .now
            return actual
        }
        try finishEffectBlock(id)
        item.revision += 1
        let frame = Int(seconds * 8000)
        try await item.stream?.seek(toByte: 44 + 2 * frame)
        item.effects = try effects?.makeRenderer()
        item.frame = frame
        return item.position
    }

    func advance(_ resource: PlaybackResource, frames: Int) async throws -> (position: Double, duration: Double, ended: Bool) {
        let id = resource.request.requestId
        guard let item = media[id], item.started else { throw CancellationError() }
        let count = try await item.advance(frames: frames)
        guard media[id] === item else { throw CancellationError() }
        record(item, count: count)
        // 设备时钟到顶后仍按原游标补读短块。尾帧未核对完时保留当前流，由下一拍继续。
        let ended = item.directNetwork
            ? (item.local?.directStreamEnded == true)
            : (item.frame == item.frames && item.local?.awaitingFilePlayback != true &&
               (item.hardwareConsumed == nil || item.hardwareConsumed == item.frames))
        return (item.position, item.duration, ended)
    }

    private func record(_ item: PlayerMedia, count: Int) {
        renderedFrames += count
        peak = max(peak, item.peak)
        if item.online { streamFrames += count }
    }
}

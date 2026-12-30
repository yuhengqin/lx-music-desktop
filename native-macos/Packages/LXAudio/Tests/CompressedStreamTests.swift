#if DEBUG
import AVFoundation
import Darwin
import os
import Testing
@testable import LXAudio

private final class StreamServerProcess: Sendable {
    private struct ExitState: Sendable {
        var status: Int32?
        var waiters: [UUID: CheckedContinuation<Int32?, Never>] = [:]
    }

    private let server = Process()
    private let control = Pipe()
    private let output = Pipe()
    private let exitState = OSAllocatedUnfairLock(initialState: ExitState())

    init(scriptPath: String, filePath: String) {
        server.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        server.arguments = ["node", scriptPath, filePath]
        server.standardInput = control
        server.standardOutput = output
    }

    var input: FileHandle { control.fileHandleForWriting }
    var outputHandle: FileHandle { output.fileHandleForReading }

    func start() throws {
        // 必须在 run() 之前注册退出回调，避免短命进程退出时漏发通知。
        server.terminationHandler = { [exitState] process in
            let status = process.terminationStatus
            let waiters = exitState.withLock { state -> [CheckedContinuation<Int32?, Never>] in
                state.status = status
                defer { state.waiters.removeAll() }
                return Array(state.waiters.values)
            }
            for waiter in waiters { waiter.resume(returning: status) }
        }
        try server.run()
    }

    func closeOutput() {
        try? output.fileHandleForReading.close()
    }

    func stop(expectCleanExit: Bool) async throws {
        try? control.fileHandleForWriting.close()
        closeOutput()
        var status = await waitForExit(timeout: .seconds(2))
        if status == nil {
            if server.isRunning { server.terminate() }
            status = await waitForExit(timeout: .seconds(2))
        }
        if status == nil {
            let pid = server.processIdentifier
            if pid > 0 && kill(pid, 0) != 0 && errno == ESRCH {
                status = exitState.withLock { $0.status }
            } else if pid > 0 {
                kill(pid, SIGKILL)
                status = await waitForExit(timeout: .seconds(1))
                if status == nil && kill(pid, 0) != 0 && errno == ESRCH {
                    status = exitState.withLock { $0.status }
                }
            }
        }
        if expectCleanExit {
            guard let status, status == 0 else {
                throw LocalAudioError.failed("b06_stream_server 退出异常 status=\(status.map(String.init) ?? "timeout")")
            }
        }
    }

    private func waitForExit(timeout: Duration) async -> Int32? {
        if let existing = exitState.withLock({ $0.status }) { return existing }
        let id = UUID()
        let timer = Task { [exitState] in
            do { try await Task.sleep(for: timeout) } catch { return }
            let waiter = exitState.withLock { $0.waiters.removeValue(forKey: id) }
            waiter?.resume(returning: nil)
        }
        defer { timer.cancel() }
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let existing = exitState.withLock { state -> Int32? in
                    if let status = state.status { return status }
                    state.waiters[id] = continuation
                    return nil
                }
                if let existing { continuation.resume(returning: existing) }
            }
        } onCancel: {
            let waiter = exitState.withLock { $0.waiters.removeValue(forKey: id) }
            waiter?.resume(returning: nil)
        }
    }
}

// B06 验证系统增量解码能否直接接入 B05。沿用真实下载器及其背压，仅在校验地址后转入本机 TCP。
extension AudioIntegration {
    @Test("压缩媒体在下载完毕前已有非静音音效输出", arguments: [
        "mp3", "flac", "m4a", "vorbis.ogg", "opus.ogg", "flac.ogg", "vorbis.oga", "opus.oga", "flac.oga",
    ])
    func compressedStream(_ name: String) async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + name)
        defer { try? FileManager.default.removeItem(at: file) }
        let codec = String(name.prefix { $0 != "." })
        var flags = ["-c:a", ["mp3": "libmp3lame", "opus": "libopus", "m4a": "aac"][codec] ?? codec]
        if codec == "vorbis" { flags += ["-strict", "experimental"] }
        if codec == "m4a" { flags += ["-movflags", "+faststart"] }
        if name.contains(".") { flags += ["-f", "ogg"] }
        try synthesize(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
                        "-ac", "2", "-threads", "1"] + flags, to: file)
        let length = try #require(file.resourceValues(forKeys: [.fileSizeKey]).fileSize)
        let scriptPath = onlineFixtures.deletingLastPathComponent()
            .appendingPathComponent("Compatibility/Audio/b06_stream_server.mjs").path
        let server = StreamServerProcess(scriptPath: scriptPath, filePath: file.path)
        var received = 0, prefixFrames = 0
        let decoder = try CompressedSignal()
        try server.start()
        let fixture: OnlineHTTPFixture
        do {
            var lines = server.outputHandle.bytes.lines.makeAsyncIterator()
            let portLine = try await lines.next()
            server.closeOutput()
            let port: Int = try #require(portLine.flatMap(Int.init))
            fixture = OnlineHTTPFixture(port: port)
            let transfer = try MediaDownloader(adapt: fixture.adapt).open("https://media.example.invalid/signal",
                offset: nil, validator: nil, options: .init(), bounded: true)
            defer { transfer.cancel() }
            for try await part in transfer.parts {
                switch part {
                case .response(let response):
                    try #require(response.statusCode == 200 && response.expectedContentLength == length)
                case .bytes(let bytes, _):
                    received += bytes.count
                    for first in stride(from: 0, to: bytes.count, by: 1024) {
                        try decoder.append(bytes.subdata(in: first..<min(first + 1024, bytes.count)))
                    }
                    transfer.consumed()
                    if received == length * 2 / 3 {
                        prefixFrames = decoder.processed
                        try #require(prefixFrames > 0 && decoder.audible && decoder.changed)
                        try server.input.write(contentsOf: Data([1]))
                    }
                }
            }
            try decoder.finish()
            try await server.stop(expectCleanExit: true)
        } catch {
            try? await server.stop(expectCleanExit: false)
            throw error
        }
        #expect(received == length && fixture.requests.count == 1)
        #expect(decoder.processed > prefixFrames && prefixFrames > 0)
        // FLAC 须解出末包的全部有效帧，其他编码可能在两端带有填充。
        if codec == "flac" { #expect(decoder.frames == 192_000) }
        else { #expect((192_000...194_048).contains(decoder.frames)) }
        print("B06", name, "bytes", received, "prefixFrames", prefixFrames, "decodedFrames", decoder.frames)
    }
}

// AudioFileStream 的回调在 ParseBytes 内同步完成。只接受此处生成的 48 kHz 双声道样本。
private final class CompressedSignal {
    private var stream: AudioFileStreamID?
    private var failure: (any Error)?
    private let graph: SoundEffectGraph
    private let block: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private var converter: AudioConverterRef?
    private var bytesPerPacket: UInt32 = 0
    private var used = 0
    private(set) var frames = 0
    private(set) var audible = false
    private(set) var changed = false
    var processed: Int { graph.processedFrames }

    init() throws {
        var settings = SoundEffects()
        settings.equalizer = EqualizerPreset.builtIn[0]
        graph = try SoundEffectGraph(settings: settings, sampleRate: 48_000)
        let format = try #require(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        block = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(SoundEffectGraph.blockSize)))
        block.frameLength = block.frameCapacity
        output = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096))
        let status = AudioFileStreamOpen(Unmanaged.passUnretained(self).toOpaque(), { _, _, _, _ in }, {
            client, size, count, data, descriptions in
            let target = Unmanaged<CompressedSignal>.fromOpaque(client).takeUnretainedValue()
            guard target.failure == nil else { return }
            do { try target.decode(size, count, data, descriptions) }
            catch { target.failure = error }
        }, 0, &stream)
        try check(status)
    }

    deinit {
        if let stream { AudioFileStreamClose(stream) }
        if let converter { AudioConverterDispose(converter) }
    }

    private func check(_ status: OSStatus) throws {
        if status != noErr { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    func append(_ bytes: Data) throws {
        let handle = try #require(stream)
        try bytes.withUnsafeBytes { try check(AudioFileStreamParseBytes(handle, UInt32($0.count), $0.baseAddress, [])) }
        if let failure { throw failure }
    }

    func finish() throws {
        let handle = try #require(stream)
        try check(AudioFileStreamParseBytes(handle, 0, nil, []))
        if let failure { throw failure }
        try convert([])
        if used > 0 { try render() }
    }

    private func openConverter() throws {
        let handle = try #require(stream)
        var desc = AudioStreamBasicDescription(), size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioFileStreamGetProperty(handle, kAudioFileStreamProperty_DataFormat, &size, &desc))
        try #require(desc.mSampleRate == 48_000 && desc.mChannelsPerFrame == 2)
        bytesPerPacket = desc.mBytesPerPacket
        try check(AudioConverterNew(&desc, output.format.streamDescription, &converter))
        let decoder = try #require(converter)
        let key = kAudioFileStreamProperty_MagicCookieData
        if AudioFileStreamGetPropertyInfo(handle, key, &size, nil) == noErr, size > 0 {
            var cookie = Data(count: Int(size))
            try cookie.withUnsafeMutableBytes { try check(AudioFileStreamGetProperty(handle, key, &size, $0.baseAddress!)) }
            try cookie.withUnsafeBytes {
                try check(AudioConverterSetProperty(decoder, kAudioConverterDecompressionMagicCookie, size, $0.baseAddress!))
            }
        }
    }

    private func decode(_ size: UInt32, _ count: UInt32, _ data: UnsafeRawPointer,
                        _ descriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?) throws {
        if converter == nil { try openConverter() }
        var packets: [PacketInput.Packet] = []
        for i in 0..<Int(count) {
            let stride = bytesPerPacket
            let desc = descriptions?[i] ?? AudioStreamPacketDescription(mStartOffset: Int64(i) * Int64(stride),
                mVariableFramesInPacket: 0, mDataByteSize: stride)
            let length = Int(desc.mDataByteSize)
            try #require(length > 0 && desc.mStartOffset >= 0 && desc.mStartOffset <= Int64(size) - Int64(length))
            packets.append(.init(data: Data(bytes: data + Int(desc.mStartOffset), count: length),
                                 frames: desc.mVariableFramesInPacket))
        }
        if !packets.isEmpty { try convert(packets) }
    }

    private func convert(_ packets: [PacketInput.Packet]) throws {
        let decoder = try #require(converter)
        let input = PacketInput(packets)
        defer { withExtendedLifetime(input) {} }
        while true {
            output.frameLength = output.frameCapacity
            var count = output.frameCapacity
            let status = AudioConverterFillComplexBuffer(decoder, { _, count, buffers, descriptions, context in
                guard let context else { return kAudio_ParamError }
                let batch = Unmanaged<PacketInput>.fromOpaque(context).takeUnretainedValue()
                return batch.next(count, buffers, descriptions)
            }, Unmanaged.passUnretained(input).toOpaque(), &count, output.mutableAudioBufferList, nil)
            if status != PacketInput.needsMore { try check(status) }
            try #require(count <= output.frameCapacity)
            output.frameLength = count
            let samples = try #require(output.floatChannelData)
            for i in 0..<Int(output.frameLength) {
                for ch in 0..<2 { block.floatChannelData![ch][used] = samples[ch][i] }
                frames += 1
                used += 1
                if used == SoundEffectGraph.blockSize { try render() }
            }
            if status == PacketInput.needsMore || count == 0 { break }
        }
    }

    private func render() throws {
        let channels = try #require(block.floatChannelData)
        for ch in 0..<2 { (channels[ch] + used).update(repeating: 0, count: SoundEffectGraph.blockSize - used) }
        let before = Array(UnsafeBufferPointer(start: channels[0], count: used))
        try graph.processBlock(block)
        for i in 0..<used {
            let value = channels[0][i]
            if !value.isFinite || !channels[1][i].isFinite { throw LocalAudioError.invalidPCM }
            audible = audible || abs(value) > 0.001
            changed = changed || abs(value - before[i]) > 0.0001
        }
        used = 0
    }
}

// convert 在同步调用内串行索取数据，每个包仅提供一次。只有全部 HTTP 数据交付后才发送 EOF。
private final class PacketInput {
    // 明确区分本次分包已耗尽和整条流已结束。
    static let needsMore: OSStatus = 1
    struct Packet {
        let data: Data
        let frames: UInt32
    }
    private let packets: [Packet]
    private var cursor = 0
    private let desc = UnsafeMutablePointer<AudioStreamPacketDescription>.allocate(capacity: 1)
    private var bytes: NSData?

    init(_ packets: [Packet]) {
        self.packets = packets
        desc.initialize(to: AudioStreamPacketDescription())
    }

    deinit { desc.deinitialize(count: 1); desc.deallocate() }

    func next(_ count: UnsafeMutablePointer<UInt32>, _ buffers: UnsafeMutablePointer<AudioBufferList>,
              _ descriptions: UnsafeMutablePointer<UnsafeMutablePointer<AudioStreamPacketDescription>?>?) -> OSStatus {
        guard cursor < packets.count else {
            count.pointee = 0
            return packets.isEmpty ? noErr : Self.needsMore
        }
        let packet = packets[cursor]
        cursor += 1
        let storage = packet.data as NSData
        bytes = storage
        let size = UInt32(storage.length)
        count.pointee = 1
        buffers.pointee.mNumberBuffers = 1
        buffers.pointee.mBuffers = AudioBuffer(mNumberChannels: 2, mDataByteSize: size,
                                               mData: UnsafeMutableRawPointer(mutating: storage.bytes))
        desc.pointee = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: packet.frames, mDataByteSize: size)
        descriptions?.pointee = desc
        return noErr
    }
}
#endif

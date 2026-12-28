import AVFoundation
import Accelerate

/// 一个实例仅供一个串行 PCM 生产者使用。换 IR 时在生产者之外准备新图，
/// 在两块之间移交所有权。音频回调只消费已经处理好的 PCM。
public final class SoundEffectGraph {
    public static let blockSize = PartitionedConvolver.block
    public private(set) var settings: SoundEffects
    public let sampleRate: Double
    private let directory: URL?
    private let eq: PeakingEQ?
    private let analyzer: SpectrumAnalyzer?
    private let convolver: PartitionedConvolver?
    private var compressor: LinkedCompressor?
    private var surround: SurroundPanner?
    private var offlineStartConsumed = false
    private var offline: OfflineEngine?

    public private(set) var processedFrames = 0
    public var convolutionFrames: Int { (convolver?.blocks ?? 0) * Self.blockSize }
    public var spectrumTransforms: Int { analyzer?.transforms ?? 0 }
    /// 仅卷积的 FIR 尾长。EQ 的 IIR 历史和 TimePitch 的延迟不计入。
    public var convolutionTailFrames: Int { (convolver?.impulseFrames ?? 1) - 1 }
    /// 兼容原调用方，含义同 convolutionTailFrames，不能据此判定整链排空。
    public var tailFrames: Int { convolutionTailFrames }
    public var bypassed: Bool {
        compressor == nil && analyzer == nil && !settings.usesTimePitch
    }

    public init(settings: SoundEffects, sampleRate: Double, impulseDirectory: URL? = nil) throws {
        try settings.validate(sampleRate: sampleRate)
        self.settings = settings
        self.sampleRate = sampleRate
        directory = impulseDirectory
        eq = try PeakingEQ(settings.equalizer, sampleRate: sampleRate)
        analyzer = settings.spectrumEnabled ? try SpectrumAnalyzer() : nil
        if let preset = settings.reverb, preset.wetGain > 0 {
            guard let directory else { throw SoundEffectError.missingImpulse(preset.fileName) }
            let response = try ImpulseResponse(preset: preset, directory: directory, sampleRate: sampleRate)
            convolver = try PartitionedConvolver(response)
        } else {
            convolver = nil
        }
        if settings.surroundEnabled {
            surround = SurroundPanner(settings: settings, sampleRate: sampleRate)
        }
        let maximumPan = settings.surroundEnabled ? 1 : abs(settings.pan)
        // 已选混响预设时即使 dry=1、wet=0 也保留压缩器，避免湿增益跨零产生约 19 dB 突变。
        // 仅未选择混响且其他音效全关时保持逐样本直通。
        if settings.reverb != nil || eq != nil || maximumPan > 0 {
            compressor = LinkedCompressor(sampleRate: sampleRate, maximumPan: maximumPan)
        }
    }

    /// 由控制端在确认路由之后调用。失败时原图及其快照保持可用。
    public func rebuilt(for binding: AudioOutputBinding) throws -> SoundEffectGraph {
        let graph = try SoundEffectGraph(settings: settings, sampleRate: binding.device.sampleRate, impulseDirectory: directory)
        if let surround { graph.surround?.phase = surround.phase }
        return graph
    }

    /// 暂停、停止或播放出错时由串行所有者调用，下次从正中开始。
    public func resetSurroundPhase() { surround?.phase = 0 }

    public func setVolume(_ value: Float) throws {
        guard (0...1).contains(value) else { throw SoundEffectError.invalidParameter("音量") }
        settings.volume = value
    }

    public func setMuted(_ value: Bool) { settings.muted = value }

    /// 最近完整的 256 帧窗口，单位 dBFS。频率为 bin × sampleRate / 256。
    public func spectrum() -> [Float]? { analyzer?.snapshot() }

    /// 直接 DSP 入口。每次原地处理一个 512 帧立体声块。最后一块补零，
    /// EQ 开启时继续送零直至滤波器衰减，再为卷积预留 convolutionTailFrames。
    public func processBlock(_ buffer: AVAudioPCMBuffer) throws {
        guard !offlineStartConsumed else { throw SoundEffectError.offlineStartConsumed }
        guard !settings.usesTimePitch else {
            throw SoundEffectError.invalidParameter("变速变调须使用手动渲染")
        }
        guard buffer.frameLength == Self.blockSize else { throw LocalAudioError.invalidPCM }
        try checkInput(buffer)
        if bypassed && settings.outputGain == 1 { return }
        processInput(buffer)
        processOutput(buffer)
    }

    /// 在非实时线程排程一段 PCM。输入所有权交给图，频谱与 EQ 在排程前原地处理。
    /// 如需保留 EQ 尾音，调用方须在排程前为输入补零。起播失败后须换新图和原始输入。
    public func startOffline(input: AVAudioPCMBuffer) throws {
        try startOffline(input: input) {
            let engine = try OfflineEngine(format: input.format, settings: settings)
            return {
                engine.node.scheduleBuffer(input)
                try engine.start()
                self.offline = engine
            }
        }
    }

    // 预检和建图不改写输入。进入原地 DSP 后，即使起播抛错也不可复用该图。
    func startOffline(input: AVAudioPCMBuffer, prepare: () throws -> () throws -> Void) throws {
        guard !offlineStartConsumed else { throw SoundEffectError.offlineStartConsumed }
        guard processedFrames == 0, input.frameLength > 0 else { throw LocalAudioError.invalidPCM }
        try checkInput(input)
        let start = try prepare()
        offlineStartConsumed = true
        processInput(input)
        try start()
    }

    // 仅用于在线手动渲染。首个 renderOffline 之前时钟不走，控制端可先启动空图。
    func prepareStreaming(format: AVAudioFormat) throws {
        guard !offlineStartConsumed else { throw SoundEffectError.offlineStartConsumed }
        guard processedFrames == 0, settings.usesTimePitch, format.sampleRate == sampleRate,
              format.channelCount == 2, !format.isInterleaved, format.commonFormat == .pcmFormatFloat32
        else { throw LocalAudioError.invalidPCM }
        let engine = try OfflineEngine(format: format, settings: settings)
        try engine.start()
        offline = engine
        offlineStartConsumed = true
    }

    /// 保持同一个离线引擎和滤波历史。节点消费前独占该缓冲，调用方不可覆写。
    func enqueueOffline(_ input: AVAudioPCMBuffer) throws {
        guard let offline, input.frameLength == Self.blockSize else { throw LocalAudioError.invalidPCM }
        try checkInput(input)
        processInput(input)
        offline.node.scheduleBuffer(input)
    }

    /// 手动拉取一块。输入结束后仍可继续拉取，保留 TimePitch 延迟和混响尾音。
    public func renderBlock(to output: AVAudioPCMBuffer) throws {
        try checkFormat(output)
        guard let offline, output.frameCapacity >= Self.blockSize else { throw LocalAudioError.invalidPCM }
        try offline.render(to: output)
        processOutput(output)
    }

    private func checkFormat(_ buffer: AVAudioPCMBuffer) throws {
        guard buffer.format.sampleRate == sampleRate, buffer.format.channelCount == 2,
              !buffer.format.isInterleaved, buffer.floatChannelData != nil
        else { throw LocalAudioError.invalidPCM }
    }

    private func checkInput(_ buffer: AVAudioPCMBuffer) throws {
        try checkFormat(buffer)
        let channels = buffer.floatChannelData!
        // 两路一起校验，避免坏样本进入滤波器状态后污染后续所有块。
        for ch in 0..<2 {
            let samples = UnsafeBufferPointer(start: channels[ch], count: Int(buffer.frameLength))
            guard samples.allSatisfy(\.isFinite) else { throw LocalAudioError.invalidPCM }
        }
    }

    private func processInput(_ buffer: AVAudioPCMBuffer) {
        guard eq != nil || analyzer != nil else { return }
        let channels = buffer.floatChannelData!
        let frames = Int(buffer.frameLength)
        for offset in stride(from: 0, to: frames, by: Self.blockSize) {
            let count = min(Self.blockSize, frames - offset)
            let left = channels[0] + offset
            let right = channels[1] + offset
            analyzer?.append(left, right, count: count)
            eq?.process(left, right, count: count)
        }
    }

    private func processOutput(_ buffer: AVAudioPCMBuffer) {
        let channels = buffer.floatChannelData!
        let left = channels[0]
        let right = channels[1]
        let n = Self.blockSize
        if !bypassed { processedFrames += n }
        if let preset = settings.reverb {
            if let convolver {
                convolver.process(left: left, right: right, dry: preset.dryGain, wet: preset.wetGain)
            } else if preset.dryGain != 1 {
                var dry = preset.dryGain
                vDSP_vsmul(left, 1, &dry, left, 1, vDSP_Length(n))
                vDSP_vsmul(right, 1, &dry, right, 1, vDSP_Length(n))
            }
        }
        compressor?.process(left, right, count: n)
        // equalpower 立体声平移，中心位置保持原有左右声道。
        if surround != nil {
            surround?.process(left, right, count: n)
        } else if settings.pan != 0 {
            let angle = abs(settings.pan) * .pi / 2
            let near = settings.pan > 0 ? right : left
            let far = settings.pan > 0 ? left : right
            var mix = sin(angle)
            var attenuation = max(0, cos(angle))
            vDSP_vsma(far, 1, &mix, near, 1, near, 1, vDSP_Length(n))
            vDSP_vsmul(far, 1, &attenuation, far, 1, vDSP_Length(n))
        }
        var gain = settings.outputGain
        if gain == 0 {
            vDSP_vclr(left, 1, vDSP_Length(n))
            vDSP_vclr(right, 1, vDSP_Length(n))
        } else if gain != 1 {
            vDSP_vsmul(left, 1, &gain, left, 1, vDSP_Length(n))
            vDSP_vsmul(right, 1, &gain, right, 1, vDSP_Length(n))
        }
    }
}

private final class OfflineEngine {
    let engine: AVAudioEngine
    let node: AVAudioPlayerNode
    private let frames = AVAudioFrameCount(SoundEffectGraph.blockSize)

    init(format: AVAudioFormat, settings: SoundEffects) throws {
        do { try LocalPCMPlayer.requireComponents(offline: true) }
        catch { throw SoundEffectError.unavailableComponent("MultiChannelMixer / GenericOutput") }
        engine = AVAudioEngine()
        node = AVAudioPlayerNode()
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: frames)
        engine.attach(node)
        if settings.usesTimePitch {
            var description = AudioComponentDescription(componentType: kAudioUnitType_FormatConverter,
                                                        componentSubType: kAudioUnitSubType_NewTimePitch,
                                                        componentManufacturer: kAudioUnitManufacturer_Apple,
                                                        componentFlags: 0, componentFlagsMask: 0)
            guard AudioComponentFindNext(nil, &description) != nil else {
                throw SoundEffectError.unavailableComponent("AVAudioUnitTimePitch")
            }
            let pitch = AVAudioUnitTimePitch()
            pitch.rate = settings.rate
            pitch.pitch = settings.pitchCents
            engine.attach(pitch)
            engine.connect(node, to: pitch, format: format)
            engine.connect(pitch, to: engine.mainMixerNode, format: format)
        } else {
            engine.connect(node, to: engine.mainMixerNode, format: format)
        }
    }

    func start() throws {
        engine.prepare()
        try engine.start()
        try AudioNodePlayback.play(node, offline: true)
    }

    func render(to output: AVAudioPCMBuffer) throws {
        let status = try engine.renderOffline(frames, to: output)
        guard status == .success, output.frameLength == frames else {
            throw LocalAudioError.failed("音效渲染中断，状态 \(status.rawValue)，输出 \(output.frameLength) 帧")
        }
    }

    deinit {
        node.stop()
        engine.stop()
    }
}

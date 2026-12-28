import Foundation

public enum SoundEffectError: LocalizedError, Equatable {
    case invalidParameter(String)
    case unknownImpulse(String)
    case missingImpulse(String)
    case invalidImpulse(String)
    case fftSetup
    case unavailableComponent(String)
    case offlineStartConsumed

    public var errorDescription: String? {
        switch self {
        case .invalidParameter(let field): "音效参数无效（\(field)）"
        case .unknownImpulse(let name): "未注册的混响文件 \(name)"
        case .missingImpulse(let name): "缺少混响文件 \(name)"
        case .invalidImpulse(let name): "混响文件损坏或格式不支持 \(name)"
        case .fftSetup: "无法初始化音效 FFT"
        case .unavailableComponent(let name): "无法加载系统音频组件 \(name)"
        case .offlineStartConsumed: "本图已尝试离线起播，请重建音效图"
        }
    }
}

public struct EqualizerPreset: Equatable, Sendable {
    public static let frequencies = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    public static let q = 1.4
    public let name: String
    public let gains: [Double]

    public init(name: String, gains: [Double]) throws {
        guard gains.count == Self.frequencies.count, gains.allSatisfy({ (-15...15).contains($0) })
        else { throw SoundEffectError.invalidParameter("十段增益应为 −15 至 15 dB") }
        self.init(name, gains)
    }

    private init(_ name: String, _ gains: [Double]) {
        self.name = name
        self.gains = gains
    }

    public static let builtIn: [Self] = [
        Self("pop", [6, 5, -3, -2, 5, 4, -4, -3, 6, 4]),
        Self("dance", [4, 3, -4, -6, 0, 0, 3, 4, 4, 5]),
        Self("rock", [7, 6, 2, 1, -3, -4, 2, 1, 4, 5]),
        Self("classical", [6, 7, 1, 2, -1, 1, -4, -6, -7, -8]),
        Self("vocal", [-5, -6, -4, -3, 3, 4, 5, 4, -3, -3]),
        Self("slow", [5, 4, 2, 0, -2, 0, 3, 6, 7, 8]),
        Self("electronic", [6, 5, 0, -5, -4, 0, 6, 8, 8, 7]),
        Self("subwoofer", [8, 7, 5, 4, 0, 0, 0, 0, 0, 0]),
        Self("soft", [-5, -5, -4, -4, 3, 2, 4, 4, 0, 0]),
    ]
}

public struct ReverbPreset: Equatable, Sendable {
    public let name: String
    public let fileName: String
    public var dryGain: Float
    public var wetGain: Float

    private init(_ name: String, _ fileName: String, _ dry: Float, _ wet: Float) {
        self.name = name
        self.fileName = fileName
        dryGain = dry
        wetGain = wet
    }

    public init(fileName: String) throws {
        guard let preset = Self.registered.first(where: { $0.fileName == fileName })
        else { throw SoundEffectError.unknownImpulse(fileName) }
        self = preset
    }

    // 只接受旧播放器注册表。目录里另有未注册的 medium-room1.wav。
    public static let registered: [Self] = [
        Self("telephone", "filter-telephone.wav", 0, 3),
        Self("s2_r4_bd", "s2_r4_bd.wav", 1.8, 0.9),
        Self("bright_hall", "bright-hall.wav", 0.8, 2.4),
        Self("cinema_diningroom", "cinema-diningroom.wav", 0.6, 2.3),
        Self("dining_living_true_stereo", "dining-living-true-stereo.wav", 0.6, 1.8),
        Self("living_bedroom_leveled", "living-bedroom-leveled.wav", 0.6, 2.1),
        Self("spreader50_65ms", "spreader50-65ms.wav", 1, 2.5),
        Self("s3_r1_bd", "s3_r1_bd.wav", 1.8, 0.8),
        Self("matrix_1", "matrix-reverb1.wav", 1.5, 0.9),
        Self("matrix_2", "matrix-reverb2.wav", 1.3, 1),
        Self("cardiod_35_10_spread", "cardiod-35-10-spread.wav", 1.8, 0.6),
        Self("tim_omni_35_10_magnetic", "tim-omni-35-10-magnetic.wav", 1, 0.2),
        Self("feedback_spring", "feedback-spring.wav", 1.8, 0.8),
    ]
}

/// 路由之外保存的值快照。重建图时重新准备滤波器和 IR，不继承旧图的延迟线。
public struct SoundEffects: Equatable, Sendable {
    public var equalizer: EqualizerPreset?
    public var rate: Float = 1
    public var preservesPitch = true
    public var semitones: Float = 0
    public var reverb: ReverbPreset?
    public var pan: Float = 0
    /// 开启时环绕接管静态声像。两项沿用旧版滑杆单位，半径除以 10，每度耗时为速度值 × 2 ms。
    public var surroundEnabled = false
    public var surroundRadius: Float = 5
    public var surroundSpeed: Float = 25
    public var volume: Float = 1
    public var muted = false
    public var spectrumEnabled = false

    public init() {}

    public var pitchFactor: Float {
        get { exp2(semitones / 12) }
        set { semitones = 12 * log2(newValue) }
    }

    /// TimePitch 的最终音分。pitchFactor 始终只表示独立变调倍率。
    public var pitchCents: Float { (semitones + (preservesPitch ? 0 : 12 * log2(rate))) * 100 }
    public var usesTimePitch: Bool { rate != 1 || semitones != 0 }
    public var outputGain: Float { muted ? 0 : volume }

    func validate(sampleRate: Double) throws {
        guard (8_000...192_000).contains(sampleRate) else { throw SoundEffectError.invalidParameter("采样率") }
        guard (1.0 / 32...32).contains(rate) else { throw SoundEffectError.invalidParameter("速率") }
        guard (-24...24).contains(semitones) else { throw SoundEffectError.invalidParameter("音高") }
        guard (-2400...2400).contains(pitchCents) else { throw SoundEffectError.invalidParameter("叠加后的音高") }
        guard (-1...1).contains(pan) else { throw SoundEffectError.invalidParameter("声像") }
        guard (1...30).contains(surroundRadius) else { throw SoundEffectError.invalidParameter("环绕半径") }
        guard (1...50).contains(surroundSpeed) else { throw SoundEffectError.invalidParameter("环绕速度") }
        guard (0...1).contains(volume) else { throw SoundEffectError.invalidParameter("音量") }
        if let reverb {
            guard (0...5).contains(reverb.dryGain), (0...5).contains(reverb.wetGain)
            else { throw SoundEffectError.invalidParameter("干湿增益") }
        }
    }
}

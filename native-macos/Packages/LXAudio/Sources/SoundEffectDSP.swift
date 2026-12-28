import Accelerate
import Foundation

final class PeakingEQ {
    private let setup: vDSP_biquad_SetupD
    private var leftDelay: [Double]
    private var rightDelay: [Double]
    private var input = [Double](repeating: 0, count: PartitionedConvolver.block)
    private var output = [Double](repeating: 0, count: PartitionedConvolver.block)

    init?(_ preset: EqualizerPreset?, sampleRate: Double) throws {
        guard let preset else { return nil }
        var coefficients = [Double]()
        for (frequency, gain) in zip(EqualizerPreset.frequencies, preset.gains)
            where gain != 0 && Double(frequency) < sampleRate / 2 {
            let omega = 2 * Double.pi * Double(frequency) / sampleRate
            let alpha = sin(omega) / (2 * EqualizerPreset.q)
            let a = pow(10, gain / 40)
            let a0 = 1 + alpha / a
            let b1 = -2 * cos(omega) / a0
            coefficients += [(1 + alpha * a) / a0, b1, (1 - alpha * a) / a0, b1, (1 - alpha / a) / a0]
        }
        guard !coefficients.isEmpty else { return nil }
        let sections = coefficients.count / 5
        guard let filter = vDSP_biquad_CreateSetupD(coefficients, vDSP_Length(sections))
        else { throw SoundEffectError.invalidParameter("无法创建均衡器") }
        setup = filter
        leftDelay = .init(repeating: 0, count: 2 * sections + 2)
        rightDelay = .init(repeating: 0, count: 2 * sections + 2)
    }

    deinit { vDSP_biquad_DestroySetupD(setup) }

    func process(_ left: UnsafeMutablePointer<Float>, _ right: UnsafeMutablePointer<Float>, count: Int) {
        let n = vDSP_Length(count)
        vDSP_vspdp(left, 1, &input, 1, n)
        vDSP_biquadD(setup, &leftDelay, input, 1, &output, 1, n)
        vDSP_vdpsp(output, 1, left, 1, n)
        vDSP_vspdp(right, 1, &input, 1, n)
        vDSP_biquadD(setup, &rightDelay, input, 1, &output, 1, n)
        vDSP_vdpsp(output, 1, right, 1, n)
    }
}

final class SpectrumAnalyzer {
    static let size = 256
    private let fft: ComplexFFT
    private let bins = ComplexBuffer(size: size)
    private let window: [Float]
    private let scale: Float
    private var filled = 0
    private var levels = [Float](repeating: -160, count: size / 2)
    private(set) var transforms = 0

    init() throws {
        fft = try ComplexFFT(size: Self.size)
        var values = [Float](repeating: 0, count: Self.size)
        vDSP_blkman_window(&values, vDSP_Length(Self.size), 0)
        window = values
        scale = 2 / values.reduce(0, +)
    }

    func append(_ left: UnsafePointer<Float>, _ right: UnsafePointer<Float>, count: Int) {
        var split = bins[0]
        for i in 0..<count {
            split.realp[filled] = (left[i] + right[i]) * 0.5 * window[filled]
            filled += 1
            if filled == Self.size {
                vDSP_vclr(split.imagp, 1, vDSP_Length(Self.size))
                fft.transform(split)
                vDSP_zvabs(&split, 1, &levels, 1, vDSP_Length(levels.count))
                for k in levels.indices {
                    let magnitude = levels[k] * scale * (k == 0 ? 0.5 : 1)
                    levels[k] = 20 * log10(max(magnitude, 1e-8))
                }
                filled = 0
                transforms += 1
            }
        }
    }

    // 只在调用方读取时复制，后续 FFT 写入不会触发写时复制。
    func snapshot() -> [Float]? { transforms == 0 ? nil : levels.map { $0 } }
}

/// 旧版轨迹为 r × (sin θ, cos θ, cos θ)。水平角折回前半平面后，
/// 等功率平移的交叉系数和远端系数分别为 |sin θ| 和 |cos θ|。
struct SurroundPanner {
    private let radius: Double
    private let step: Double
    var phase = 0.0

    init(settings: SoundEffects, sampleRate: Double) {
        radius = Double(settings.surroundRadius) / 10
        step = 2 * .pi / (sampleRate * 360 * 0.002 * Double(settings.surroundSpeed))
    }

    mutating func process(_ left: UnsafeMutablePointer<Float>, _ right: UnsafeMutablePointer<Float>, count: Int) {
        for i in 0..<count {
            let x = sin(phase)
            let z = cos(phase)
            let gain = Float(1 / max(1, radius * sqrt(1 + z * z)))
            let near = x >= 0 ? right : left
            let far = x >= 0 ? left : right
            near[i] = (near[i] + Float(abs(x)) * far[i]) * gain
            far[i] *= Float(abs(z)) * gain
            phase += step
            if phase >= 2 * .pi { phase -= 2 * .pi }
        }
    }
}

/// 左右声道共享增益包络。沿用 DynamicsCompressorNode 默认参数，在 attack 内另限峰。
struct LinkedCompressor {
    private let attack: Float
    private let release: Float
    private let ceiling: Float
    private var gain: Float = 1

    init(sampleRate: Double, maximumPan: Float) {
        // 预留后级声像把两路同相信号汇到单侧所需的余量。
        ceiling = 0.99 / (1 + sin(maximumPan * .pi / 2))
        attack = Float(exp(-1 / (0.003 * sampleRate)))
        release = Float(exp(-1 / (0.25 * sampleRate)))
    }

    mutating func process(_ left: UnsafeMutablePointer<Float>, _ right: UnsafeMutablePointer<Float>, count: Int) {
        let threshold: Float = -24
        let knee: Float = 30
        let ratio: Float = 12
        for i in 0..<count {
            let peak = max(abs(left[i]), abs(right[i]))
            let delta = 20 * log10(max(peak, 1e-8)) - threshold
            let over = max(0, delta + knee / 2)
            let compressed = delta >= knee / 2 ? delta : over * over / (2 * knee)
            let target = pow(10, (1 / ratio - 1) * compressed / 20)
            let coefficient = target < gain ? attack : release
            gain = target + coefficient * (gain - target)
            let safe = min(gain, ceiling / max(peak, 1e-8))
            left[i] *= safe
            right[i] *= safe
        }
    }
}

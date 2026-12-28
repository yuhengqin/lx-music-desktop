import Accelerate

/// 连续的 split complex 矩阵。FFT 和乘加只借用行指针，不复制 Swift 数组。
final class ComplexBuffer {
    let size: Int
    private let storage: UnsafeMutablePointer<Float>

    init(size: Int, rows: Int = 1) {
        self.size = size
        storage = .allocate(capacity: 2 * size * rows)
        storage.initialize(repeating: 0, count: 2 * size * rows)
    }

    deinit { storage.deallocate() }

    subscript(row: Int) -> DSPSplitComplex {
        let real = storage + 2 * size * row
        return DSPSplitComplex(realp: real, imagp: real + size)
    }
}

final class ComplexFFT {
    let setup: FFTSetup
    let logSize: vDSP_Length

    init(size: Int) throws {
        logSize = vDSP_Length(size.trailingZeroBitCount)
        guard let setup = vDSP_create_fftsetup(logSize, FFTRadix(kFFTRadix2))
        else { throw SoundEffectError.fftSetup }
        self.setup = setup
    }

    deinit { vDSP_destroy_fftsetup(setup) }

    func transform(_ data: DSPSplitComplex, inverse: Bool = false) {
        var split = data
        vDSP_fft_zip(setup, &split, 1, logSize, FFTDirection(inverse ? FFT_INVERSE : FFT_FORWARD))
    }
}

/// 等长分区 OLA。输入每块只变换一次，用环形历史频谱与各分区相乘后统一逆变换。
final class PartitionedConvolver {
    static let block = 512
    private static let size = 2 * block
    private let fft: ComplexFFT
    private let partitions: Int
    private let filters: ComplexBuffer
    private let history: ComplexBuffer
    private let sum = ComplexBuffer(size: size)
    private let overlap = ComplexBuffer(size: block)
    private let crossfeed: Bool
    private var head = 0
    private(set) var blocks = 0
    let impulseFrames: Int

    init(_ impulse: ImpulseResponse) throws {
        let n = Self.block
        fft = try ComplexFFT(size: Self.size)
        impulseFrames = impulse.frames
        partitions = (impulse.frames + n - 1) / n
        crossfeed = impulse.channels == 4
        filters = ComplexBuffer(size: Self.size, rows: impulse.channels * partitions)
        history = ComplexBuffer(size: Self.size, rows: 2 * partitions)
        for channel in 0..<impulse.channels {
            let source = impulse.pcm.floatChannelData![channel]
            for part in 0..<partitions {
                let filter = filters[channel * partitions + part]
                let start = part * n
                filter.realp.update(from: source + start, count: min(n, impulse.frames - start))
                fft.transform(filter)
            }
        }
    }

    /// 每次原地处理两路各 512 帧。输入已同时变换，写回左声道不会覆盖右路需要的历史。
    func process(left: UnsafeMutablePointer<Float>, right: UnsafeMutablePointer<Float>, dry: Float, wet: Float) {
        let n = Self.block
        for channel in 0..<2 {
            let input = history[channel * partitions + head]
            input.realp.update(from: channel == 0 ? left : right, count: n)
            vDSP_vclr(input.realp + n, 1, vDSP_Length(n))
            vDSP_vclr(input.imagp, 1, vDSP_Length(Self.size))
            fft.transform(input)
        }
        for channel in 0..<2 {
            let total = sum[0]
            vDSP_vclr(total.realp, 1, vDSP_Length(Self.size * 2))
            // 双声道按声道独立卷积。四声道依次为 L→L、L→R、R→L、R→R。
            if crossfeed {
                accumulate(input: 0, filter: channel, into: total)
                accumulate(input: 1, filter: channel + 2, into: total)
            } else {
                accumulate(input: channel, filter: channel, into: total)
            }
            fft.transform(total, inverse: true)
            let output = channel == 0 ? left : right
            let tail = channel == 0 ? overlap[0].realp : overlap[0].imagp
            let scale = wet / Float(Self.size)
            for i in 0..<n {
                output[i] = dry * output[i] + scale * (total.realp[i] + tail[i])
            }
            tail.update(from: total.realp + n, count: n)
        }
        head = (head + 1) % partitions
        blocks += 1
    }

    private func accumulate(input: Int, filter: Int, into total: DSPSplitComplex) {
        var destination = total
        var addend = total
        var previous = head
        for part in 0..<partitions {
            var x = history[input * partitions + previous]
            var h = filters[filter * partitions + part]
            vDSP_zvma(&x, 1, &h, 1, &addend, 1, &destination, 1, vDSP_Length(Self.size))
            previous = previous == 0 ? partitions - 1 : previous - 1
        }
    }
}

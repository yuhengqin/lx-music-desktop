// AVAudioFile.framePosition 的 setter 可能抛 Objective-C 异常，不能用 Swift catch 隔离。
// 仅在独立进程探测，逐帧与同一文件顺序解码的中点对照。
import AVFoundation

NSSetUncaughtExceptionHandler { exception in
    print(exception.name.rawValue, exception.reason ?? "未知原因")
    exit(2)
}

let url = URL(fileURLWithPath: CommandLine.arguments[1])
let frame = Int64(CommandLine.arguments[2])!
do {
    let file = try AVAudioFile(forReading: url)
    let reference = try AVAudioFile(forReading: url)
    let format = file.processingFormat
    let actual = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2048)!
    let expected = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2048)!
    func frequency(_ buffer: AVAudioPCMBuffer) -> Double {
        let n = Int(buffer.frameLength)
        guard n > 0 else { return 0 }
        var cycles = 0, negative = false
        for i in 0..<n {
            let sample = buffer.floatChannelData![0][i]
            if sample < -0.01 { negative = true }
            if negative && sample > 0.01 { cycles += 1; negative = false }
        }
        return Double(cycles) * format.sampleRate / Double(n)
    }
    file.framePosition = frame
    let position = file.framePosition
    try file.read(into: actual)
    var initial = 0.0
    var left = frame
    while left > 0 {
        try reference.read(into: expected, frameCount: UInt32(min(left, 2048)))
        if expected.frameLength == 0 { break }
        if left == frame { initial = frequency(expected) }
        left -= Int64(expected.frameLength)
    }
    try reference.read(into: expected)
    var energy = 0.0
    var peak: Float = 0
    var delta: Float = 0
    let n = Int(actual.frameLength)
    guard n > 0, expected.frameLength == actual.frameLength, left == 0 else {
        print("读出帧数异常 \(n)")
        exit(1)
    }
    for channel in 0..<Int(format.channelCount) {
        for i in 0..<n {
            let sample = actual.floatChannelData![channel][i]
            peak = max(peak, abs(sample))
            energy += Double(sample) * Double(sample)
            delta = max(delta, abs(sample - expected.floatChannelData![channel][i]))
        }
    }
    let rms = sqrt(energy / Double(n * Int(format.channelCount)))
    print(position, n, rms, peak, delta, format.sampleRate, format.channelCount, initial, frequency(actual))
} catch {
    let ns = error as NSError
    print(ns.domain, ns.code)
    exit(1)
}

import AVFoundation
import LXNetwork

/// 受控样本的标准 PCM16 WAV。首部可跨包，拖动保留已核对的格式，续传保留不足一帧的尾部。
struct OnlineWAV {
    struct Format: Equatable {
        let rate: Int
        let channels: Int
        let length: Int
        var stride: Int { channels * 2 }
        var supportsEffects: Bool { (1...2).contains(channels) && (8000...192_000).contains(rate) }

        init(_ data: Data) throws {
            guard data.count >= 44 else { throw OnlinePlaybackError.invalidWAV }
            func number(_ offset: Int, _ count: Int) -> Int {
                data[offset..<(offset + count)].reversed().reduce(0) { $0 << 8 | Int($1) }
            }
            let rate = number(24, 4), channels = number(22, 2), size = number(40, 4)
            guard data.starts(with: "RIFF".utf8), data[8..<16].elementsEqual("WAVEfmt ".utf8),
                  number(16, 4) == 16, number(20, 2) == 1, number(34, 2) == 16,
                  (1...8).contains(channels), rate > 0, number(28, 4) == rate * channels * 2,
                  number(32, 2) == channels * 2, data[36..<40].elementsEqual("data".utf8),
                  size > 0, size.isMultiple(of: channels * 2), number(4, 4) == size + 36
            else { throw OnlinePlaybackError.invalidWAV }
            guard size + 44 <= RequestGuard.maxResponseBytes else { throw ScriptHTTPError.tooLarge }
            self.rate = rate
            self.channels = channels
            length = size + 44
        }
    }

    private(set) var format: Format?
    private(set) var nextByte = 0
    private(set) var length: Int?
    private(set) var validator: String?
    private(set) var pcm = PCMStatistics()
    private var buffer = Data()
    private var needsHeader = true
    var available: Int { needsHeader ? 0 : format.map { buffer.count / $0.stride } ?? 0 }

    // 音效路径先单独收齐首部，再按字节限流。半帧也占用容量。
    mutating func writableBytes(capacity: Int) -> Int {
        guard !needsHeader, let format else { return 44 - buffer.count }
        let limit = capacity * format.stride
        // removeFirst 可能留下带偏移的 Data 切片，定期释放已消费的底层存储。
        if buffer.startIndex >= limit { buffer = buffer.withUnsafeBytes { Data($0) } }
        return limit - buffer.count
    }

    func withSamples<T>(_ body: (UnsafeRawBufferPointer) throws -> T) rethrows -> T {
        try buffer.withUnsafeBytes(body)
    }

    mutating func seek(to offset: Int) throws {
        guard let format, offset == 0 || (offset >= 44 && (offset - 44).isMultiple(of: format.stride))
        else { throw OnlinePlaybackError.invalidRange }
        nextByte = offset
        needsHeader = offset == 0
        buffer = Data()
        pcm = PCMStatistics()
    }

    mutating func accept(_ response: HTTPURLResponse, range: Int?) throws {
        let code = response.statusCode
        switch code {
        case 300...399: throw OnlinePlaybackError.redirect(code)
        case 403: throw OnlinePlaybackError.forbidden
        case 404: throw OnlinePlaybackError.missing
        case 410: throw OnlinePlaybackError.gone
        case 416:
            guard let range, range == nextByte, let format,
                  let header = response.value(forHTTPHeaderField: "Content-Range"),
                  let match = header.wholeMatch(of: /bytes \*\/([0-9]+)/),
                  let total = Int(match.1), (1...RequestGuard.maxResponseBytes).contains(total),
                  total == length, total == format.length, range >= total
            else { throw OnlinePlaybackError.invalidRange }
            throw OnlinePlaybackError.rangeNotSatisfiable(range)
        case 500...599: throw OnlinePlaybackError.server(code)
        case 200, 206: break
        default: throw OnlinePlaybackError.http(code)
        }
        func field(_ name: String) -> String? { response.value(forHTTPHeaderField: name) }
        guard (field("Content-Encoding") ?? "identity").lowercased() == "identity"
        else { throw OnlinePlaybackError.invalidResponse }
        let tag = field("ETag").flatMap { $0.hasPrefix("W/") ? nil : $0 } ?? field("Last-Modified")
        if let range {
            guard code == 206, let header = field("Content-Range"),
                  let match = header.wholeMatch(of: /bytes ([0-9]+)-([0-9]+)\/([0-9]+)/),
                  Int(match.1) == range, let total = Int(match.3), total > range, Int(match.2) == total - 1,
                  length == nil || length == total, validator == nil || validator == tag
            else { throw OnlinePlaybackError.invalidRange }
            length = total
        } else {
            guard code == 200, field("Content-Range") == nil else { throw OnlinePlaybackError.invalidRange }
            validator = tag
        }
        if let value = field("Content-Length") {
            guard let count = Int(value), count > 0, count <= RequestGuard.maxResponseBytes,
                  length == nil || length == nextByte + count else { throw OnlinePlaybackError.invalidResponse }
            length = nextByte + count
        }
        if let length, length > RequestGuard.maxResponseBytes { throw ScriptHTTPError.tooLarge }
        if code == 206, validator == nil, let tag {
            validator = tag
        }
    }

    mutating func append(_ bytes: Data, forEffects: Bool = false) throws {
        guard bytes.count <= (length ?? RequestGuard.maxResponseBytes) - nextByte
        else { throw OnlinePlaybackError.invalidResponse }
        nextByte += bytes.count
        buffer.append(bytes)
        if needsHeader, buffer.count >= 44 {
            let parsed = try Format(buffer)
            guard !forEffects || parsed.supportsEffects else { throw OnlinePlaybackError.invalidWAV }
            guard format == nil || format == parsed, length == nil || length == parsed.length, nextByte <= parsed.length
            else { throw OnlinePlaybackError.invalidWAV }
            format = parsed
            needsHeader = false
            length = parsed.length
            buffer.removeFirst(44)
        }
    }

    /// 仅消费完整帧，使用与本地路径相同的逐采样统计。输出为交错小端 PCM16。
    mutating func read(_ frames: Int) throws -> Data {
        guard let format, frames > 0, frames <= available else { throw OnlinePlaybackError.invalidWAV }
        let count = frames * format.stride
        var block = Data(buffer.prefix(count))
        try block.withUnsafeMutableBytes { bytes in
            var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                mNumberChannels: UInt32(format.channels), mDataByteSize: UInt32(count), mData: bytes.baseAddress))
            try pcm.append(&list, count: frames, rate: Double(format.rate), pcm16: true)
        }
        buffer.removeFirst(count)
        return block
    }
}

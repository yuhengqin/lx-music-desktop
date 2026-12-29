import AudioToolbox
import AVFoundation
import Darwin
import Foundation

/// 单逻辑流 Ogg FLAC 的最后一个 granule position 是累计样本帧数。
public struct OggFLACTiming: Sendable, Encodable {
    public let frames: Int64
    public let rate: Int
    public let channels: Int
    public var duration: Double { Double(frames) / Double(rate) }
}

private struct OggPage {
    let flags: UInt8
    let serial: UInt32
    let sequence: UInt32
    let granule: Int64
    let segments: Data
    let payload: Data
    let payloadOffset: Int64

    private static let table: [UInt32] = (0..<256).map { index in
        var value = UInt32(index) << 24
        for _ in 0..<8 {
            value = value & 0x80000000 == 0 ? value << 1 : (value << 1) ^ 0x04C11DB7
        }
        return value
    }

    private static let rates = [88_200, 176_400, 192_000, 8_000, 16_000, 22_050,
                                24_000, 32_000, 44_100, 48_000, 96_000]

    func blockLength(at offset: Int, available: Int, channels: Int, rate: Int) throws -> Int {
        let invalid = LocalAudioError.invalidContainer("FLAC 帧头")
        guard available >= 6, payload[offset] == 0xff, payload[offset + 1] & 0xfe == 0xf8 else { throw invalid }
        let assignment = Int(payload[offset + 3] >> 4)
        guard assignment <= 10, (assignment < 8 ? assignment + 1 : 2) == channels else {
            throw LocalAudioError.invalidContainer("FLAC 声道")
        }
        // RFC 9639 §9.1，变长帧号或采样号之后依次是可选块长、可选采样率和 CRC-8。
        let leading = (~payload[offset + 4]).leadingZeroBitCount
        var index = offset + 4 + max(1, leading)
        guard leading != 1, leading < 8, index < offset + available else { throw invalid }
        func read(_ count: Int) throws -> Int {
            guard index + count < offset + available else { throw invalid }
            defer { index += count }
            return payload[index..<(index + count)].reduce(0) { ($0 << 8) | Int($1) }
        }
        let code = Int(payload[offset + 2] >> 4)
        let block: Int
        switch code {
        case 1: block = 192
        case 2...5: block = 576 << (code - 2)
        case 6, 7: block = try read(code - 5) + 1
        case 8...15: block = 256 << (code - 8)
        default: throw invalid
        }
        let rateCode = Int(payload[offset + 2] & 0x0f)
        let frameRate: Int
        switch rateCode {
        case 0: frameRate = rate
        case 1...11: frameRate = Self.rates[rateCode - 1]
        case 12: frameRate = try read(1) * 1_000
        case 13: frameRate = try read(2)
        case 14: frameRate = try read(2) * 10
        default: throw invalid
        }
        guard frameRate == rate else { throw LocalAudioError.invalidContainer("FLAC 帧采样率") }
        return block
    }

    init(_ file: FileHandle) throws {
        func read(_ count: Int) throws -> Data {
            guard count > 0 else { return Data() }
            guard let bytes = try file.read(upToCount: count), bytes.count == count else {
                throw LocalAudioError.truncated
            }
            return bytes
        }
        var header = try read(27)
        guard header.starts(with: "OggS".utf8), header[4] == 0, header[5] & ~7 == 0,
              header[26] > 0 else { throw LocalAudioError.invalidContainer("Ogg 页头") }
        flags = header[5]
        func field(_ offset: Int) -> UInt32 {
            header.withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self)) }
        }
        serial = field(14)
        sequence = field(18)
        granule = header.withUnsafeBytes { Int64(littleEndian: $0.loadUnaligned(fromByteOffset: 6, as: Int64.self)) }
        segments = try read(Int(header[26]))
        payloadOffset = try Int64(bitPattern: file.offset())
        payload = try read(segments.reduce(0) { $0 + Int($1) })
        let expected = field(22)
        header[22...25] = Data(repeating: 0, count: 4)
        var crc: UInt32 = 0
        for bytes in [header, segments, payload] {
            bytes.withUnsafeBytes { raw in
                for byte in raw {
                    crc = (crc << 8) ^ Self.table[Int(crc >> 24) ^ Int(byte)]
                }
            }
        }
        guard crc == expected else { throw LocalAudioError.invalidContainer("Ogg CRC") }
    }
}

extension LocalAudio {
    static func validateOggCodec(_ file: FileHandle, ext: String) throws {
        try file.seek(toOffset: 0)
        let packet = try OggPage(file).payload
        guard packet.starts(with: [0x7f] + "FLAC".utf8) || packet.starts(with: [1] + "vorbis".utf8)
                || packet.starts(with: "OpusHead".utf8) else { throw LocalAudioError.unsupportedCodec(ext) }
    }

    public func oggFLACTiming() throws -> OggFLACTiming? {
        try parseOggFLAC(collectSlices: false)?.timing
    }

    struct OggFLACLayout: Sendable {
        let timing: OggFLACTiming
        let header: [UInt8]
        let slices: [OggFLACSlice]
        let virtualSize: Int64
    }

    func parseOggFLAC(collectSlices: Bool) throws -> OggFLACLayout? {
        guard ext == "ogg" || ext == "oga" else { return nil }
        let file = try FileHandle(forReadingFrom: url)
        defer { file.closeFile() }
        let first = try OggPage(file)
        guard first.flags == 2, first.sequence == 0, first.granule == 0 else {
            throw LocalAudioError.invalidContainer("Ogg BOS")
        }
        let packet = first.payload
        guard packet.starts(with: [0x7f] + "FLAC".utf8) else { return nil }
        // 映射头、原生标志和 34 字节 STREAMINFO 必须独占首个 BOS 页。
        guard first.segments == Data([51]), packet[5] == 1, packet[6] == 0,
              packet[9..<13].elementsEqual("fLaC".utf8), packet[13..<17].elementsEqual([0, 0, 0, 34])
        else { throw LocalAudioError.invalidContainer("Ogg FLAC STREAMINFO") }
        func number(_ range: Range<Int>) -> Int { packet[range].reduce(0) { ($0 << 8) | Int($1) } }
        let minBlock = number(17..<19), maxBlock = number(19..<21)
        let rate = number(27..<30) >> 4
        let channels = Int(packet[29] >> 1 & 7) + 1
        let bits = (number(29..<31) >> 4 & 31) + 1
        let declared = Int64(number(30..<35) & 0xf_ffff_ffff)
        guard minBlock >= 16, maxBlock >= minBlock, (1...655350).contains(rate),
              (1...8).contains(channels), (4...32).contains(bits) else {
            throw LocalAudioError.invalidContainer("FLAC 采样格式")
        }

        var slices: [OggFLACSlice] = []
        var virtualOffset: Int64 = 42
        var sequence: UInt32 = 1
        var continuation = false
        var frames: Int64 = 0
        let headerCount = number(7..<9)
        var headers = 0
        var metadata = true
        var lastMetadata = false
        var block = 0
        while true {
            try Task.checkCancellation()
            let page = try OggPage(file)
            guard page.serial == first.serial, page.sequence == sequence, page.flags & 2 == 0,
                  (page.flags & 1 != 0) == continuation else {
                throw LocalAudioError.invalidContainer("Ogg 逻辑流或页序号")
            }
            if collectSlices && !page.payload.isEmpty {
                let length = Int64(page.payload.count)
                slices.append(OggFLACSlice(virtualStart: virtualOffset, fileOffset: page.payloadOffset, length: length))
                virtualOffset += length
            }
            sequence &+= 1
            continuation = page.segments.last == 255
            var packets = 0, offset = 0
            var startOfPacket = page.flags & 1 == 0
            for lace in page.segments {
                if startOfPacket {
                    if metadata {
                        guard lace >= 4 else { throw LocalAudioError.invalidContainer("FLAC 元数据包") }
                        lastMetadata = page.payload[offset] & 0x80 != 0
                    } else {
                        // 读到下一帧才确定上一帧不是末帧，跨页和同页多包遵循同一规则。
                        guard frames == 0 || block >= minBlock else { throw LocalAudioError.invalidContainer("FLAC 块长") }
                        block = try page.blockLength(at: offset, available: Int(lace), channels: channels, rate: rate)
                        guard block <= maxBlock else { throw LocalAudioError.invalidContainer("FLAC 块长") }
                    }
                }
                offset += Int(lace)
                startOfPacket = lace < 255
                if startOfPacket {
                    packets += 1
                    if metadata {
                        headers += 1
                        metadata = !lastMetadata
                        guard headerCount == 0 || (metadata ? headers < headerCount : headers == headerCount)
                        else { throw LocalAudioError.invalidContainer("FLAC 元数据包数量") }
                    } else {
                        frames += Int64(block)
                    }
                }
            }
            let eos = page.flags & 4 != 0
            if packets == 0 {
                guard page.granule == -1, !eos else { throw LocalAudioError.invalidContainer("Ogg 续页") }
                continue
            }
            guard page.granule == frames, frames <= 0xf_ffff_ffff else {
                throw LocalAudioError.invalidContainer("Ogg FLAC granule")
            }
            if eos {
                guard !continuation, !metadata, frames > 0, declared == 0 || frames == declared,
                      try file.read(upToCount: 1)?.isEmpty != false else {
                    throw LocalAudioError.invalidContainer("Ogg FLAC EOS")
                }
                var header = Array(packet.dropFirst(9))
                if declared == 0 {
                    // 修补原生 FLAC STREAMINFO 的 36 位 total_samples 字段（偏移 21...25）。
                    header[21] = (header[21] & 0xf0) | UInt8((frames >> 32) & 0x0f)
                    header[22] = UInt8((frames >> 24) & 0xff)
                    header[23] = UInt8((frames >> 16) & 0xff)
                    header[24] = UInt8((frames >> 8) & 0xff)
                    header[25] = UInt8(frames & 0xff)
                }
                let timing = OggFLACTiming(frames: frames, rate: rate, channels: channels)
                return OggFLACLayout(timing: timing, header: header, slices: slices, virtualSize: virtualOffset)
            }
        }
    }
}

struct OggFLACSlice: Sendable {
    let virtualStart: Int64
    let fileOffset: Int64
    let length: Int64
}

/// 零拷贝只读虚拟 fLaC 数据源，仅在 ExtAudioFileDispose 与 AudioFileClose 完成后关闭描述符。
private final class VirtualFLACSource: @unchecked Sendable {
    let fd: Int32
    let header: [UInt8]
    let slices: [OggFLACSlice]
    let virtualSize: Int64

    init(fd: Int32, header: [UInt8], slices: [OggFLACSlice], virtualSize: Int64) {
        self.fd = fd
        self.header = header
        self.slices = slices
        self.virtualSize = virtualSize
    }

    func sliceIndex(for offset: Int64) -> Int? {
        var low = 0
        var high = slices.count - 1
        while low <= high {
            let mid = (low + high) / 2
            let slice = slices[mid]
            if offset < slice.virtualStart {
                high = mid - 1
            } else if offset >= slice.virtualStart + slice.length {
                low = mid + 1
            } else {
                return mid
            }
        }
        return nil
    }

    func read(at position: Int64, count: Int, into dst: UnsafeMutableRawPointer) -> (Int, OSStatus) {
        guard position >= 0 else { return (0, kAudioFilePositionError) }
        guard position < virtualSize, count > 0 else { return (0, noErr) }
        var pos = position
        var remaining = min(count, Int(min(Int64(count), virtualSize - position)))
        var written = 0
        let headerCount = Int64(header.count)
        if pos < headerCount {
            let copyCount = min(remaining, Int(headerCount - pos))
            header.withUnsafeBytes { raw in
                dst.copyMemory(from: raw.baseAddress!.advanced(by: Int(pos)), byteCount: copyCount)
            }
            pos += Int64(copyCount)
            written += copyCount
            remaining -= copyCount
        }
        guard remaining > 0 else { return (written, noErr) }
        guard var idx = sliceIndex(for: pos) else { return (written, kAudioFilePositionError) }
        while remaining > 0 && idx < slices.count {
            let slice = slices[idx]
            let inSlice = pos - slice.virtualStart
            let available = Int(slice.length - inSlice)
            let toRead = min(remaining, available)
            var done = 0
            while done < toRead {
                let got = pread(fd, dst.advanced(by: written + done), toRead - done, slice.fileOffset + inSlice + Int64(done))
                if got < 0 {
                    if errno == EINTR { continue }
                    return (written + done, kAudioFileUnspecifiedError)
                }
                if got == 0 {
                    // 底层文件在已校验的切片结束前提前截断，保留实际字节数并返回错误。
                    return (written + done, kAudioFileUnspecifiedError)
                }
                done += got
            }
            pos += Int64(done)
            written += done
            remaining -= done
            idx += 1
        }
        return (written, noErr)
    }
}

private let oggFLACReadProc: AudioFile_ReadProc = { client, inPosition, requestCount, buffer, actualCount in
    let source = Unmanaged<VirtualFLACSource>.fromOpaque(client).takeUnretainedValue()
    let (copied, status) = source.read(at: inPosition, count: Int(requestCount), into: buffer)
    actualCount.pointee = UInt32(copied)
    return status
}

private let oggFLACSizeProc: AudioFile_GetSizeProc = { client in
    Unmanaged<VirtualFLACSource>.fromOpaque(client).takeUnretainedValue().virtualSize
}

/// 绕开 macOS 27.0 原生 AVAudioFile 对多秒 OGG FLAC 在 ~48,128 帧处提前返回 eofErr 的缺陷。
final class OggFLACDecoder {
    let format: AVAudioFormat
    let totalFrames: Int64
    let rate: Double
    private var context: UnsafeMutableRawPointer?
    private var fd: Int32 = -1
    private var audioFile: AudioFileID?
    private var extFile: ExtAudioFileRef?
    private var closed = false

    init(_ audio: LocalAudio) throws {
        guard let layout = try audio.parseOggFLAC(collectSlices: true) else {
            throw LocalAudioError.invalidContainer("非 OGG FLAC 文件")
        }
        let timing = layout.timing
        guard let clientFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(timing.rate),
                                               channels: AVAudioChannelCount(timing.channels), interleaved: false) else {
            throw LocalAudioError.invalidPCM
        }
        let path = audio.url.path(percentEncoded: false)
        let openedFD = open(path, O_RDONLY | O_CLOEXEC)
        guard openedFD >= 0 else {
            throw LocalAudioError.system("打开 OGG FLAC", NSError(domain: NSPOSIXErrorDomain, code: Int(errno)))
        }
        let source = VirtualFLACSource(fd: openedFD, header: layout.header, slices: layout.slices, virtualSize: layout.virtualSize)
        let retained = Unmanaged.passRetained(source).toOpaque()
        var af: AudioFileID?
        let openStatus = AudioFileOpenWithCallbacks(retained, oggFLACReadProc, nil, oggFLACSizeProc, nil, kAudioFileFLACType, &af)
        guard openStatus == noErr, let af else {
            Unmanaged<VirtualFLACSource>.fromOpaque(retained).release()
            Darwin.close(openedFD)
            throw LocalAudioError.decoding("OggFLAC.AudioFileOpenWithCallbacks", NSError(domain: NSOSStatusErrorDomain, code: Int(openStatus)))
        }
        var ext: ExtAudioFileRef?
        let wrapStatus = ExtAudioFileWrapAudioFileID(af, false, &ext)
        guard wrapStatus == noErr, let ext else {
            AudioFileClose(af)
            Unmanaged<VirtualFLACSource>.fromOpaque(retained).release()
            Darwin.close(openedFD)
            throw LocalAudioError.decoding("OggFLAC.ExtAudioFileWrap", NSError(domain: NSOSStatusErrorDomain, code: Int(wrapStatus)))
        }
        var asbd = clientFormat.streamDescription.pointee
        let propStatus = ExtAudioFileSetProperty(ext, kExtAudioFileProperty_ClientDataFormat,
                                                 UInt32(MemoryLayout<AudioStreamBasicDescription>.size), &asbd)
        guard propStatus == noErr else {
            ExtAudioFileDispose(ext)
            AudioFileClose(af)
            Unmanaged<VirtualFLACSource>.fromOpaque(retained).release()
            Darwin.close(openedFD)
            throw LocalAudioError.decoding("OggFLAC.ClientDataFormat", NSError(domain: NSOSStatusErrorDomain, code: Int(propStatus)))
        }
        format = clientFormat
        totalFrames = timing.frames
        rate = Double(timing.rate)
        fd = openedFD
        context = retained
        audioFile = af
        extFile = ext
    }

    func seek(to frame: Int64) throws {
        guard !closed, let extFile else { throw LocalAudioError.failed("OGG FLAC 解码器已关闭") }
        let clamped = max(0, min(frame, max(0, totalFrames - 1)))
        let status = ExtAudioFileSeek(extFile, clamped)
        guard status == noErr else {
            throw LocalAudioError.decoding("OggFLAC.Seek", NSError(domain: NSOSStatusErrorDomain, code: Int(status)))
        }
    }

    func read(into buffer: AVAudioPCMBuffer) throws -> Bool {
        guard !closed, let extFile else { throw LocalAudioError.failed("OGG FLAC 解码器已关闭") }
        buffer.frameLength = buffer.frameCapacity
        var count = buffer.frameCapacity
        let status = ExtAudioFileRead(extFile, &count, buffer.mutableAudioBufferList)
        guard status == noErr else {
            throw LocalAudioError.decoding("OggFLAC.Read", NSError(domain: NSOSStatusErrorDomain, code: Int(status)))
        }
        buffer.frameLength = count
        return count > 0
    }

    func close() {
        guard !closed else { return }
        closed = true
        if let extFile {
            ExtAudioFileDispose(extFile)
            self.extFile = nil
        }
        if let audioFile {
            AudioFileClose(audioFile)
            self.audioFile = nil
        }
        if let context {
            Unmanaged<VirtualFLACSource>.fromOpaque(context).release()
            self.context = nil
        }
        if fd >= 0 {
            Darwin.close(fd)
            fd = -1
        }
    }

    deinit {
        close()
    }
}

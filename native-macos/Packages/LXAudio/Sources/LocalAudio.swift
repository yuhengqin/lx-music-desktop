import AVFoundation
import LXDomain

public enum LocalAudioError: Error, Equatable, Sendable {
    case missing, empty, notLocalFile, unsupportedExtension(String)
    case invalidContainer(String), truncated, noFrames, invalidPCM
    case noAudioTrack
    case unsupportedCodec(_ stage: String, domain: String? = nil, code: Int? = nil, underlying: Int? = nil)
    case decodeFailed(stage: String, domain: String, code: Int, underlying: Int?)
    case incomplete(expected: Int64, actual: Int64)
    case invalidSeek, outputUnavailable, clipTooLarge, lyricsTooLarge
    case system(stage: String, domain: String, code: Int, underlying: Int?)
    case failed(String)

    static func decoding(_ stage: String, _ error: any Error) -> Self {
        let wrapped = system(stage, error)
        guard case let .system(stage, domain, code, underlying) = wrapped else { return wrapped }
        func unsupported(_ domain: String, _ code: Int) -> Bool {
            switch domain {
            case AVFoundationErrorDomain: return code == AVError.decoderNotFound.rawValue
            case NSOSStatusErrorDomain, "com.apple.coreaudio.avfaudio":
                return code == Int(kAudioFileUnsupportedDataFormatError) || code == Int(kAudioFileUnsupportedFileTypeError)
            default: return false
            }
        }
        let cause = (error as NSError).userInfo[NSUnderlyingErrorKey] as? NSError
        if unsupported(domain, code) || cause.map({ unsupported($0.domain, $0.code) }) == true {
            return .unsupportedCodec(stage, domain: domain, code: code, underlying: underlying)
        }
        return .decodeFailed(stage: stage, domain: domain, code: code, underlying: underlying)
    }

    static func system(_ stage: String, _ error: any Error) -> Self {
        if let local = error as? Self { return local }
        let ns = error as NSError
        return .system(stage: stage, domain: ns.domain, code: ns.code,
                       underlying: (ns.userInfo[NSUnderlyingErrorKey] as? NSError)?.code)
    }
}

public struct LocalAudio: Sendable {
    public let url: URL
    public let identity: TrackIdentity
    public let ext: String
    public static let extensions: Set<String> = ["wav", "flac", "mp3", "m4a", "ogg", "oga"]

    public init(_ url: URL) throws {
        guard url.isFileURL else { throw LocalAudioError.notLocalFile }
        let ext = url.pathExtension.lowercased()
        guard Self.extensions.contains(ext) else { throw LocalAudioError.unsupportedExtension(ext) }
        do {
            let info = try url.resourceValues(forKeys: [.isRegularFileKey])
            guard info.isRegularFile == true else { throw LocalAudioError.notLocalFile }
            let file = try FileHandle(forReadingFrom: url)
            defer { file.closeFile() }
            // 同一路径的 URL 可能缓存旧 fileSize。长度与头部从同一打开的文件获取。
            let size = try file.seekToEnd()
            guard size > 0 else { throw LocalAudioError.empty }
            try file.seek(toOffset: 0)
            let header = try file.read(upToCount: 12) ?? Data()
            func begins(_ tag: String, offset: Int = 0) -> Bool {
                header.dropFirst(offset).starts(with: tag.utf8)
            }
            let valid: Bool
            switch ext {
            case "wav":
                valid = begins("RIFF") && begins("WAVE", offset: 8)
                // Core Audio 会按实际文件大小缩短 length，单靠读到 EOF 会漏掉截断。
                if valid {
                    let bytes = header.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self) }
                    guard UInt64(UInt32(littleEndian: bytes)) + 8 <= size else { throw LocalAudioError.truncated }
                }
            case "mp3":
                valid = begins("ID3") || (header.count >= 2 && header[0] == 0xff && header[1] & 0xe6 == 0xe2)
            case "m4a": valid = begins("ftyp", offset: 4)
            case "flac": valid = begins("fLaC")
            default:
                valid = begins("OggS")
                if valid { try Self.validateOggCodec(file, ext: ext) }
            }
            guard valid else { throw LocalAudioError.invalidContainer(ext) }
        } catch CocoaError.fileReadNoSuchFile {
            throw LocalAudioError.missing
        } catch {
            throw LocalAudioError.system("文件检查", error)
        }
        self.url = url
        self.ext = ext
        identity = try TrackIdentity(source: .local, id: RawID(text: url.path), filePath: url.path)
    }

    func validateCodec(_ format: AudioFormatID) throws {
        switch ext {
        case "mp3" where format != kAudioFormatMPEGLayer3,
             "flac" where format != kAudioFormatFLAC:
            throw LocalAudioError.unsupportedCodec(ext)
        case "m4a":
            let supported = [kAudioFormatMPEG4AAC, kAudioFormatMPEG4AAC_HE, kAudioFormatMPEG4AAC_HE_V2,
                             kAudioFormatAppleLossless, kAudioFormatFLAC, kAudioFormatOpus, kAudioFormatMPEGLayer3]
            guard supported.contains(format) else { throw LocalAudioError.unsupportedCodec(ext) }
        default: break
        }
    }

    func open() throws -> AVAudioFile {
        do {
            let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
            try validateCodec(file.fileFormat.streamDescription.pointee.mFormatID)
            return file
        } catch {
            if ext == "m4a" {
                let tracks = AVMovie(url: url, options: nil).tracks
                if !tracks.isEmpty, !tracks.contains(where: { $0.mediaType == .audio }) {
                    throw LocalAudioError.noAudioTrack
                }
            }
            throw LocalAudioError.decoding("AVAudioFile.open", error)
        }
    }

    public func decode() throws -> FileDecode {
        var pcm = PCMStatistics()
        return try decode(open(), into: &pcm)
    }

    func decode(_ file: AVAudioFile, into pcm: inout PCMStatistics,
                       consume: (AVAudioPCMBuffer) throws -> Void = { _ in }) throws -> FileDecode {
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 4096)
        else { throw LocalAudioError.invalidPCM }
        let length = file.length
        let end: FileDecode.End
        while true {
            try Task.checkCancellation()
            do {
                try file.read(into: buffer)
            } catch {
                guard Self.isEOF(error) else { throw LocalAudioError.decoding("AVAudioFile.read", error) }
                end = .eofErr
                break
            }
            if buffer.frameLength == 0 {
                end = .emptyBuffer
                break
            }
            try pcm.append(buffer)
            try consume(buffer)
        }
        let integrity = try Self.validateEnd(frames: pcm.frames, length: length)
        let timing = try oggFLACTiming()
        if let timing {
            guard timing.frames == pcm.frames else {
                throw LocalAudioError.incomplete(expected: timing.frames, actual: pcm.frames)
            }
            guard Double(timing.rate) == pcm.sampleRate, timing.channels == pcm.channels else {
                throw LocalAudioError.invalidContainer("STREAMINFO 与 PCM 格式不符")
            }
        }
        return FileDecode(length: length, end: end, pcm: pcm,
                          integrity: timing != nil ? .granuleVerified : integrity)
    }

    static func isEOF(_ error: any Error) -> Bool {
        let ns = error as NSError
        return ns.code == -39 && [NSOSStatusErrorDomain, "com.apple.coreaudio.avfaudio"].contains(ns.domain)
    }

    @discardableResult static func validateEnd(frames: Int64, length: Int64) throws -> FileDecode.Integrity {
        guard frames > 0 else { throw LocalAudioError.noFrames }
        if length > 0 && frames < length { throw LocalAudioError.incomplete(expected: length, actual: frames) }
        return length > 0 ? .knownLength : .unverified
    }
}

public struct FileDecode: Sendable {
    public enum End: String, Sendable { case eofErr = "eofErr (-39)", emptyBuffer = "0 帧缓冲" }
    public enum Integrity: String, Sendable { case granuleVerified, knownLength, unverified }
    public let length: Int64
    public let end: End
    public let pcm: PCMStatistics
    public let integrity: Integrity
}

public struct PCMStatistics: Sendable {
    public private(set) var frames: Int64 = 0
    public private(set) var sampleRate: Double = 0
    public private(set) var channels: Int = 0
    public private(set) var peak: Float = 0
    private var squares: Double = 0
    // 以首声道带滞回的上升过零计数核对合成信号，忽略微小的零点噪声。
    private var firstNegative: Bool?
    private var negative = false
    private var cycles = 0
    var toneHz: Double? { duration.map { Double(cycles) / $0 } }
    public var duration: Double? { frames > 0 ? Double(frames) / sampleRate : nil }
    public var rms: Double? { frames > 0 ? sqrt(squares / (Double(frames) * Double(channels))) : nil }

    mutating func append(_ buffer: AVAudioPCMBuffer) throws {
        guard buffer.floatChannelData != nil else { throw LocalAudioError.invalidPCM }
        try append(buffer.mutableAudioBufferList, count: Int(buffer.frameLength), rate: buffer.format.sampleRate)
    }

    mutating func append(_ list: UnsafeMutablePointer<AudioBufferList>, count: Int, rate: Double, pcm16: Bool = false) throws {
        guard accumulate(list, count: count, rate: rate, pcm16: pcm16) else { throw LocalAudioError.invalidPCM }
    }

    mutating func merge(_ other: Self) -> Bool {
        guard frames == 0 || (channels == other.channels && sampleRate == other.sampleRate) else { return false }
        channels = other.channels
        sampleRate = other.sampleRate
        frames += other.frames
        peak = max(peak, other.peak)
        squares += other.squares
        if let first = other.firstNegative {
            if negative && !first { cycles += 1 }
            if firstNegative == nil { firstNegative = first }
            negative = other.negative
        }
        cycles += other.cycles
        return true
    }

    mutating func accumulate(_ list: UnsafeMutablePointer<AudioBufferList>, count: Int, rate: Double,
                             pcm16: Bool = false) -> Bool {
        let buffers = UnsafeMutableAudioBufferListPointer(list)
        let width = buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
        guard count > 0, width > 0, rate.isFinite, rate > 0,
              frames == 0 || (rate == sampleRate && width == channels) else { return false }
        for (index, buffer) in buffers.enumerated() {
            let n = count * Int(buffer.mNumberChannels)
            guard let data = buffer.mData, n <= Int(buffer.mDataByteSize) / (pcm16 ? 2 : 4)
            else { return false }
            for i in 0..<n {
                let value = pcm16 ? Float(data.loadUnaligned(fromByteOffset: 2 * i, as: Int16.self)) / 32768
                    : data.loadUnaligned(fromByteOffset: 4 * i, as: Float.self)
                guard value.isFinite else { return false }
                if index == 0 && i % Int(buffer.mNumberChannels) == 0 {
                    if firstNegative == nil && abs(value) > 0.01 { firstNegative = value < 0 }
                    if value < -0.01 { negative = true }
                    if negative && value > 0.01 { cycles += 1; negative = false }
                }
                squares += Double(value) * Double(value)
                peak = max(peak, abs(value))
            }
        }
        frames += Int64(count)
        sampleRate = rate
        channels = width
        return true
    }
}

import AVFoundation
import LXDomain

public struct LocalMetadata: Sendable {
    public enum Cover: Equatable, Sendable {
        case file(URL)
        case embedded(Data)
    }

    public let identity: TrackIdentity
    public let ext: String
    public var release: ReleaseIdentity {
        ReleaseIdentity(track: identity, songId: identity.id, albumName: albumName)
    }
    public let name: String
    public let singer: String
    public let albumName: String
    public let duration: Double
    public let cover: Cover?
    public let lyrics: LocalLyrics?

    public var interval: String {
        let seconds = Int(duration)
        return seconds == 0 ? "--/--" : String(format: "%02ld:%02ld", seconds / 60, seconds % 60)
    }
}

extension LocalAudio {
    /// 容器未声明总帧数时，AVAudioFile.length 可以为零。按实际解码帧数测时。
    package func durationFromFrames() throws -> Double {
        let file = try open()
        if file.length > 0 { return Double(file.length) / file.processingFormat.sampleRate }
        var pcm = PCMStatistics()
        guard let duration = try decode(file, into: &pcm).pcm.duration else { throw LocalAudioError.noFrames }
        return duration
    }

    public func metadata() async throws -> LocalMetadata {
        let asset = AVURLAsset(url: url)
        var title = ""
        var artists: [String] = []
        var album = ""
        let timing = try oggFLACTiming()
        let files = sidecars()
        var cover = (files["jpg"] ?? files["png"]).map(LocalMetadata.Cover.file)
        var lyrics = try sidecarLyrics(files)
        var duration: Double?
        do {
            let time = try await asset.load(.duration)
            if time.isNumeric, time.seconds > 0 { duration = time.seconds }
            for item in try await asset.load(.metadata) {
                let key = item.identifier?.rawValue.split(separator: "/").last?.uppercased()
                if item.commonKey == .commonKeyArtwork {
                    if cover == nil, let data = try await item.load(.dataValue), !data.isEmpty { cover = .embedded(data) }
                    continue
                }
                let trim = CharacterSet.whitespacesAndNewlines
                switch item.commonKey {
                case .commonKeyTitle: title = try await item.load(.stringValue)?.trimmingCharacters(in: trim) ?? ""
                case .commonKeyArtist:
                    if let artist = try await item.load(.stringValue)?.trimmingCharacters(in: trim), !artist.isEmpty {
                        artists.append(artist)
                    }
                case .commonKeyAlbumName: album = try await item.load(.stringValue)?.trimmingCharacters(in: trim) ?? ""
                default:
                    if lyrics == nil, key == "LYRICS" || key == "USLT",
                       let text = try await item.load(.stringValue), text.utf8.count < LocalLyrics.limit, text.utf16.count > 10 {
                        lyrics = try .parse(text)
                    }
                }
            }
            if lyrics == nil, let text = try await asset.load(.lyrics), text.utf8.count < LocalLyrics.limit, text.utf16.count > 10 {
                lyrics = try .parse(text)
            }
        } catch let error as LocalAudioError { throw error }
        catch {
            // Ogg FLAC 的 AVAsset 路径可能不可用，仍允许经 AVAudioFile 确认时长。
            guard ["ogg", "oga"].contains(ext) else { throw LocalAudioError.system("元数据", error) }
        }
        if let timing { duration = timing.duration }
        if duration == nil { duration = try durationFromFrames() }
        guard let duration, duration.isFinite, duration > 0, duration < Double(Int.max)
        else { throw LocalAudioError.noFrames }
        if ext == "flac", cover == nil, let picture = try flacPicture() { cover = .embedded(picture) }
        let fallback = url.deletingPathExtension().lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        return LocalMetadata(identity: identity, ext: url.pathExtension, name: title.isEmpty ? fallback : title,
                             singer: artists.joined(separator: "、"), albumName: album, duration: duration,
                             cover: cover, lyrics: lyrics)
    }

    private func sidecars() -> [String: URL] {
        let stem = url.deletingPathExtension().lastPathComponent
        // 可能只有音频本身的读取权限，无法列出同目录附件时继续读取内嵌信息。
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: url.deletingLastPathComponent().path)
        else { return [:] }
        var found: [String: URL] = [:]
        for name in names where name.hasPrefix(stem + ".") {
            let path = url.deletingLastPathComponent().appendingPathComponent(name)
            let key = path.pathExtension.lowercased()
            guard ["jpg", "png", "lrc", "krc"].contains(key),
                  path.deletingPathExtension().lastPathComponent == stem else { continue }
            if let existing = found[key], existing.pathExtension == key ||
                (path.pathExtension != key && existing.pathExtension < path.pathExtension) { continue }
            if (try? path.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true { found[key] = path }
        }
        return found
    }

    static func readLyrics(_ path: URL) throws -> Data? {
        let file = try FileHandle(forReadingFrom: path)
        defer { file.closeFile() }
        var data = Data()
        while data.count < LocalLyrics.limit {
            let count = min(64 * 1024, LocalLyrics.limit - data.count)
            guard let chunk = try file.read(upToCount: count), !chunk.isEmpty else {
                return data.isEmpty ? nil : data
            }
            data.append(chunk)
        }
        return nil
    }

    private func sidecarLyrics(_ files: [String: URL]) throws -> LocalLyrics? {
        for ext in ["lrc", "krc"] {
            guard let path = files[ext], let data = try Self.readLyrics(path) else { continue }
            do {
                if ext == "krc" { return try .decodeKRC(data) }
                if let text = LocalLyrics.decodeLRC(data), !text.isEmpty { return try .parse(text) }
            } catch {
                // 对齐旧版，损坏或超过解析预算的附件继续回退到下一来源。
                continue
            }
        }
        return nil
    }

    // AVAsset 的 Vorbis comment 列表可能没有独立的 FLAC PICTURE 块。
    private func flacPicture() throws -> Data? {
        let file = try FileHandle(forReadingFrom: url)
        defer { file.closeFile() }
        try file.seek(toOffset: 4)
        var first: Data?
        while true {
            guard let header = try file.read(upToCount: 4), header.count == 4 else { throw LocalAudioError.truncated }
            let size = header.dropFirst().reduce(0) { ($0 << 8) | Int($1) }
            if header[0] & 0x7f == 6 {
                guard let data = try file.read(upToCount: size), data.count == size else { throw LocalAudioError.truncated }
                var index = 0
                func integer() throws -> Int {
                    guard index + 4 <= data.count else { throw LocalAudioError.truncated }
                    defer { index += 4 }
                    return Int(data.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: index, as: UInt32.self).bigEndian })
                }
                let type = try integer()
                let mime = try integer()
                index += mime
                let description = try integer()
                index += description + 16
                let count = try integer()
                guard count > 0, index + count <= data.count else { throw LocalAudioError.truncated }
                let picture = data.subdata(in: index..<(index + count))
                if type == 3 { return picture }
                if first == nil { first = picture }
            } else {
                try file.seek(toOffset: file.offset() + UInt64(size))
            }
            if header[0] & 0x80 != 0 { return first }
        }
    }
}

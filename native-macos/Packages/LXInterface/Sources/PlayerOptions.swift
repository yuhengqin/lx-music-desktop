import Foundation
import LXAudio
import LXDomain
import LXPlayback

public struct StabilityOptions: Sendable {
    enum Mode: String, Sendable { case soak, interact }
    let mode: Mode
    let duration: Int
    let checkpoint: Int
    let effects: Bool
    let route2: Bool
    let scriptURL: URL?
}

public struct PlayerOptions: Sendable {
    public let stability: StabilityOptions?
    public let fixtures: URL
    let playlistDirectory: URL
    public let sourceMode: PlayerSourceMode
    public let probe: Bool
    public let headless: Bool
    public let outputUID: String?
    public let switchOutputUID: String?
    public let holdSeconds: Int
    public let streamPort: Int?

    public init(arguments: [String], bundled: URL) throws {
        let stable = arguments.contains("--stability-probe")
        let legacy = arguments.contains("--player-probe")
        guard !stable || !legacy else { throw ContractError.invalidField("探针互斥") }
        probe = stable || legacy
        headless = arguments.contains("--headless")
        var args = arguments[...]
        var flags = Set<String>()
        var values = [String: String]()
        while let key = args.popFirst() {
            guard flags.insert(key).inserted else { throw ContractError.invalidField(key) }
            if key == "--player-probe" || (probe && key == "--headless") ||
                (stable && ["--stability-probe", "--effects", "--sdk-route2"].contains(key)) { continue }
            guard ["--fixtures", "--stream-port"].contains(key) ||
                    (stable && ["--mode", "--duration-seconds", "--checkpoint-seconds", "--source-mode", "--output-uid", "--script"].contains(key)) ||
                    (legacy && ["--source-mode", "--output-uid", "--switch-output-uid", "--hold-seconds"].contains(key)),
                  let value = args.popFirst(), !value.isEmpty, !value.hasPrefix("--")
            else { throw ContractError.invalidField(key) }
            values[key] = value
        }
        guard let mode = PlayerSourceMode(rawValue: values["--source-mode"] ?? (legacy ? "memory" : "xpc")),
              let seconds = Int(values["--hold-seconds"] ?? "0"), (0...160).contains(seconds)
        else { throw ContractError.invalidField("音源模式或隐藏时长") }
        if stable {
            guard let scenario = StabilityOptions.Mode(rawValue: values["--mode"] ?? ""),
                  let duration = Int(values["--duration-seconds"] ?? ""), (1...86400).contains(duration),
                  let checkpoint = Int(values["--checkpoint-seconds"] ?? "60"), (1...3600).contains(checkpoint)
            else { throw ContractError.invalidField("长测模式、时长或检查点") }
            if values["--output-uid"] != nil {
                guard scenario == .soak else { throw ContractError.invalidField("仅 soak 支持 --output-uid") }
                guard !flags.contains("--effects") else {
                    throw ContractError.invalidField("离线音效未接入硬件输出，--output-uid 与 --effects 互斥")
                }
            }
            let scriptURL: URL?
            if let rawScript = values["--script"] {
                let url = URL(filePath: rawScript, directoryHint: .notDirectory)
                try PlayerFiles.checkFile(url)
                scriptURL = url
            } else {
                scriptURL = nil
            }
            stability = StabilityOptions(mode: scenario, duration: duration, checkpoint: checkpoint,
                                         effects: flags.contains("--effects"), route2: flags.contains("--sdk-route2"),
                                         scriptURL: scriptURL)
        } else { stability = nil }
        sourceMode = mode
        holdSeconds = seconds
        outputUID = values["--output-uid"]
        switchOutputUID = values["--switch-output-uid"]
        if let switchOutputUID, outputUID == nil || switchOutputUID == outputUID {
            throw ContractError.invalidField("切换需要两个不同的设备 UID")
        }
        if let raw = values["--stream-port"] {
            guard let port = Int(raw), (1...65535).contains(port) else { throw ContractError.invalidField("回环端口") }
            streamPort = port
        } else { streamPort = nil }
        fixtures = values["--fixtures"].map { URL(filePath: $0, directoryHint: .isDirectory) } ?? bundled
        playlistDirectory = !probe && values["--fixtures"] == nil ? bundled.appending(path: "Paged") : fixtures
        try PlayerFiles.checkDirectory(fixtures)
    }

    @MainActor public func session(directory: URL) throws -> PlayerSession {
        let output: PlayerOutput
        if let outputUID {
            output = .hardware(.init(selection: .device(uid: outputUID)))
        } else {
            output = probe ? .offline : .hardware(.init())
        }
        let clip = fixtures.appending(path: "runtime/\(stability != nil || holdSeconds > 0 ? 180 : 20).wav")
        return try PlayerSession(directory: directory, clip: clip, sourceMode: sourceMode,
                                 output: output, streamPort: streamPort,
                                 effectsEnabled: stability?.effects == true, rangeStream: stability != nil)
    }
}

extension FixturePlaylistAdapter {
    /// C02 保存摘要。仅为 P0-03 构造合成播放信封，不把摘要当作正式曲库的完整发行。
    @MainActor func playerQueue(localOnly: Bool, onlineLoop: Bool = false,
                                sources: Set<MusicSource>? = nil) throws -> PlayerQueue {
        // 只保留在线成员的位置，不展开五万份播放信封。逻辑索引单调递增，绕回时仍由 B04 接管。
        var online = [Int]()
        if onlineLoop {
            for offset in stride(from: 0, to: totalCount, by: Self.pageSize) {
                let page = try loadPage(listId: listId, expectedVersion: version, offset: offset)
                for (i, row) in page.rows.enumerated() {
                    guard let source = row.release?.track.source else { continue }
                    if source != .local && (sources?.contains(source) ?? true) { online.append(offset + i) }
                }
            }
        }
        return PlayerQueue(count: onlineLoop ? (online.isEmpty ? 0 : Int.max) : totalCount) { index in
            let row = try member(at: onlineLoop ? online[index % online.count] : index)
            guard let release = row.release else { throw ContractError.invalidField("source") }
            guard let id = release.track.id, id.kind == .text, let song = release.songId else {
                throw ContractError.invalidField("样本标识")
            }
            let local = localOnly || release.track.source == .local
            let name = local ? "local" : release.track.source.rawValue
            var meta = [String: Any]()
            meta["albumName"] = release.albumName
            if local {
                let path = release.track.filePath ?? "/synthetic/\(id.value).wav"
                meta["filePath"] = path
                meta["songId"] = path
            } else {
                meta["songId"] = song.value
                meta["hash"] = release.hash
                meta["albumAudioId"] = release.albumAudioId?.value
                meta["copyrightId"] = release.copyrightId
                meta["strMediaMid"] = release.strMediaMid
                if onlineLoop && sources == [.kw] {
                    meta["qualitys"] = [["type": "128k"]]
                    meta["_qualitys"] = ["128k": [String: String]()]
                }
            }
            var fields: [String: Any] = ["id": id.value, "name": row.name, "singer": row.singer,
                                         "source": name, "meta": meta]
            fields["interval"] = row.interval
            let music = try LegacyJSON(JSONSerialization.data(withJSONObject: fields, options: .sortedKeys))
            return try PlayerTrack(title: row.name, music: music, quality: local ? nil : .k128)
        }
    }
}

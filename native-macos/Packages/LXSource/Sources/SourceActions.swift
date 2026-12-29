import Foundation
import LXDomain
import LXNetwork

public struct SourceCapability: Sendable, Equatable {
    public let actions: [SourceAction]
    public let qualities: [Quality]
}

public struct SourceUpdateAlert: Sendable, Equatable {
    public let log: String
    public let updateUrl: String?
}

struct SourceActions {
    let capabilities: [MusicSource: SourceCapability]
    var alert: SourceUpdateAlert?

    init(_ reply: LegacyJSON) throws {
        guard let sources = reply["sources"], case .object = sources.value else { throw SourceHostError.invalidResponse }
        var allowed = [MusicSource: SourceCapability]()
        for platform in MusicSource.allCases {
            guard let entry = sources[platform.rawValue], case .string("music") = entry["type"]?.value else { continue }
            func strings(_ key: String) throws -> Set<String> {
                guard case .array(let items) = entry[key]?.value else { throw SourceHostError.invalidResponse }
                return Set(items.compactMap { if case .string(let text) = $0.value { return text }; return nil })
            }
            let actions = try strings("actions")
            let qualities = try strings("qualitys")
            let verbs: [SourceAction] = platform == .local ? [.musicUrl, .lyric, .pic] : [.musicUrl]
            let levels: [Quality] = platform == .local ? [] : [.k128, .k320, .flac, .flac24bit]
            allowed[platform] = SourceCapability(actions: verbs.filter { actions.contains($0.rawValue) },
                                                  qualities: levels.filter { qualities.contains($0.rawValue) })
        }
        capabilities = allowed
        alert = Self.updateAlert(reply)
    }

    private static func updateAlert(_ reply: LegacyJSON) -> SourceUpdateAlert? {
        if let value = reply["alert"], case .string(let log) = value["log"]?.value,
           !log.isEmpty, log.utf16.count <= 1027 {
            var url: String?
            if case .string(let raw) = value["updateUrl"]?.value, RequestGuard.isValidUpdateAlertUrl(raw) { url = raw }
            return SourceUpdateAlert(log: log, updateUrl: url)
        }
        return nil
    }

    static func unpack(_ reply: LegacyJSON) throws -> (value: LegacyJSON, alert: SourceUpdateAlert?) {
        guard case .number("1") = reply["__lxAction"]?.value else { return (reply, nil) }
        if case .string = reply["error"]?.value { return (reply, updateAlert(reply)) }
        guard let value = reply["value"] else { throw SourceHostError.invalidResponse }
        return (value, updateAlert(reply))
    }

    func check(_ request: SourceRequest) throws(SourceErrorCode) {
        guard let item = capabilities[request.target.track.source], item.actions.contains(request.action)
        else { throw .unsupportedAction }
        if let quality = request.target.quality, !item.qualities.contains(quality) { throw .unsupportedQuality }
    }

    // 对照 toOldMusicInfo。只发送选定字段的 JSON 原文，保留空值、缺省、数字和嵌套音质信息。
    static func message(_ request: SourceRequest, music: LegacyJSON) throws(SourceErrorCode) -> String {
        let source = request.target.track.source
        let meta = music["meta"]
        var fields = [String]()
        func put(_ key: String, _ value: LegacyJSON?) {
            if let value { fields.append("\"\(key)\":" + String(decoding: value.bytes, as: UTF8.self)) }
        }
        for key in ["name", "singer", "source", "interval"] { put(key, music[key]) }
        put("songmid", meta?["songId"])
        put("albumName", meta?["albumName"])
        if let pic = meta?["picUrl"], case .string = pic.value { put("img", pic) }
        else { fields.append(#""img":"""#) }
        fields.append(#""typeUrl":{}"#)
        let type: String
        if source == .local {
            put("filePath", meta?["filePath"])
            put("ext", meta?["ext"])
            fields.append(#""albumId":"","types":[],"_types":{}"#)
            type = request.action == .musicUrl ? "null" : #""music""#
        } else {
            put("albumId", meta?["albumId"])
            put("types", meta?["qualitys"])
            put("_types", meta?["_qualitys"])
            switch source {
            case .kg:
                for key in ["hash", "albumAudioId"] { put(key, meta?[key]) }
            case .tx:
                for key in ["strMediaMid", "albumMid"] { put(key, meta?[key]) }
                put("songId", meta?["id"])
            case .mg:
                for key in ["copyrightId", "lrcUrl", "mrcUrl", "trcUrl"] { put(key, meta?[key]) }
            default: break
            }
            guard let quality = request.target.quality else { throw .unsupportedQuality }
            type = "\"\(quality.rawValue)\""
        }
        return """
        {"source":"\(source.rawValue)","action":"\(request.action.rawValue)","info":{"type":\(type),"musicInfo":{\(fields.joined(separator: ","))}}}
        """
    }

    static func outcome(_ reply: LegacyJSON, action: SourceAction) -> SourceOutcome {
        if case .string(let code) = reply["error"]?.value {
            switch code {
            case "unsupportedAction": return .failure(code: .unsupportedAction)
            case "unsupportedQuality": return .failure(code: .unsupportedQuality)
            case "network": return .failure(code: .network)
            case "timeout": return .failure(code: .timeout)
            case "responseTooLarge": return .failure(code: .responseTooLarge)
            case "ssrfBlocked": return .failure(code: .ssrfBlocked)
            case "scriptException": return .failure(code: .scriptException)
            default: break
            }
        }
        if action == .lyric {
            func field(_ name: String, below limit: Int) -> String? {
                guard case .string(let text) = reply[name]?.value, text.utf16.count < limit else { return nil }
                return text
            }
            guard let lyric = field("lyric", below: 51201) else { return .failure(code: .invalidResponse) }
            return .lyric(lyric: lyric, tlyric: field("tlyric", below: 5120), rlyric: field("rlyric", below: 5120),
                          lxlyric: field("lxlyric", below: 8192))
        }
        guard case .string(let url) = reply.value, url.utf16.count <= 2048 else { return .failure(code: .invalidResponse) }
        do { _ = try RequestGuard.validateUserApiUrl(url) }
        catch { return .failure(code: error == .blocked ? .ssrfBlocked : .invalidResponse) }
        return action == .pic ? .pic(url: url) : .musicUrl(url: url)
    }

    static func failure(_ error: SourceHostError) -> SourceOutcome {
        switch error {
        case .timeout: .failure(code: .timeout)
        case .superseded: .failure(code: .superseded)
        case .cancelled: .cancelled
        case .syntaxError, .scriptException: .failure(code: .scriptException)
        case .responseTooLarge: .failure(code: .responseTooLarge)
        case .invalidResponse, .invalidRequest, .duplicateRequest, .expressionTooLarge, .scriptTooLarge:
            .failure(code: .invalidResponse)
        case .hostUnavailable, .instanceMismatch, .sandboxRequired, .terminationFailed: .failure(code: .hostUnavailable)
        }
    }
}

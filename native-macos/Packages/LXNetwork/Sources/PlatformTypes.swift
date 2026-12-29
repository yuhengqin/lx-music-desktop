import Foundation
import LXDomain

public enum PlatformID: String, Codable, Sendable, CaseIterable {
    case kw, kg, tx, wy, mg

    public func supports(_ action: PlatformAction) -> Bool {
        action != .tipSearch || self == .kw
    }
}

public enum LegacyPlatformID: String, Codable, Sendable, CaseIterable {
    case xm, bd
}

public enum PlatformAction: String, Codable, Sendable, CaseIterable {
    case searchMusic, tipSearch, getLyric, getPic, getMusicInfo, getAlbumInfo, getMusicDetailPageUrl, getSourceDetail
}

public enum PlatformError: Error, Codable, Equatable, Sendable, LocalizedError {
    case cancelled, timeout, rateLimited(retryAfterSeconds: Double?), emptyResponse
    case missingField(String), invalidResponse(String)
    case unsupportedAction(PlatformID, PlatformAction), unsupportedLegacyPlatform(String)
    case network(String), httpStatus(Int, String?), bridgeFailed(String), responseTooLarge, proxyInvalid

    public var errorDescription: String? {
        switch self {
        case .cancelled: "请求已取消"
        case .timeout: "请求超时"
        case .rateLimited(let delay): delay.map { "请求过于频繁，请在 \($0) 秒后重试" } ?? "请求过于频繁，请稍后重试"
        case .emptyResponse: "平台返回空响应"
        case .missingField(let field): "缺少必填字段 \(field)"
        case .invalidResponse(let reason): "平台响应无效，\(reason)"
        case .unsupportedAction(let id, let action): "\(id.rawValue) 不支持 \(action.rawValue)"
        case .unsupportedLegacyPlatform(let id): "历史平台 \(id) 已不支持在线操作"
        case .network(let message): "网络请求失败，\(message)"
        case .httpStatus(let code, let message): "HTTP 请求失败（\(code)）" + (message ?? "")
        case .bridgeFailed(let message): "平台计算失败，\(message)"
        case .responseTooLarge: "响应内容超过大小限制"
        case .proxyInvalid: "代理地址或端口无效"
        }
    }
}

public struct PlatformQuality: Codable, Sendable, Equatable {
    public let type: String
    public let size: String?
    public let hash: String?

    public init(type: String, size: String? = nil, hash: String? = nil) {
        self.type = type
        self.size = size
        self.hash = hash
    }
}

public struct PlatformRecordingBytes: Codable, Sendable, Equatable {
    public let hq: Int?
    public let lossless: [Int?]

    public init(hq: Int? = nil, lossless: [Int?] = []) {
        self.hq = hq
        self.lossless = lossless
    }
}

public struct PlatformTrack: Codable, Sendable, Equatable {
    public let source: PlatformID
    public let songmid: String
    public var songId: String?
    public var name: String
    public var singer: String
    public var albumId: String?
    public var albumName: String?
    public var interval: String?
    public var img: String?
    public var types: [PlatformQuality]
    public var qualitySizes: [String: String] {
        var result = [String: String]()
        for quality in types {
            result[quality.type] = source == .kw ? quality.size?.uppercased() : quality.size
        }
        return result
    }
    public var hash: String?
    public var albumAudioId: String?
    public var copyrightId: String?
    public var strMediaMid: String?
    public var albumMid: String?
    public var edition: String?
    public var versionHints: [String?]
    public var recordingBytes: PlatformRecordingBytes?
    public var mrcUrl: String?
    public var lrcUrl: String?
    public var trcUrl: String?
    /// 原记录保留数值拼法、字段缺省和显式空值，展示字段不能替代发行标识原文。
    public var raw: LegacyJSON?

    public init(
        source: PlatformID, songmid: String, songId: String? = nil, name: String = "", singer: String = "",
        albumId: String? = nil, albumName: String? = nil, interval: String? = nil, img: String? = nil,
        types: [PlatformQuality] = [], hash: String? = nil, albumAudioId: String? = nil,
        copyrightId: String? = nil, strMediaMid: String? = nil, albumMid: String? = nil,
        edition: String? = nil, versionHints: [String?] = [], recordingBytes: PlatformRecordingBytes? = nil,
        mrcUrl: String? = nil, lrcUrl: String? = nil, trcUrl: String? = nil, raw: LegacyJSON? = nil
    ) {
        self.source = source
        self.songmid = songmid
        self.songId = songId
        self.name = name
        self.singer = singer
        self.albumId = albumId
        self.albumName = albumName
        self.interval = interval
        self.img = img
        self.types = types
        self.hash = hash
        self.albumAudioId = albumAudioId
        self.copyrightId = copyrightId
        self.strMediaMid = strMediaMid
        self.albumMid = albumMid
        self.edition = edition
        self.versionHints = versionHints
        self.recordingBytes = recordingBytes
        self.mrcUrl = mrcUrl
        self.lrcUrl = lrcUrl
        self.trcUrl = trcUrl
        self.raw = raw
    }
}

public struct PlatformSearchPage: Codable, Sendable, Equatable {
    public let source: PlatformID
    public let list: [PlatformTrack]
    public let page: Int
    public let limit: Int
    public let total: Int
    public var allPage: Int { total == 0 ? 0 : (total - 1) / limit + 1 }
}

public struct PlatformLyric: Codable, Sendable, Equatable {
    public var lyric: String
    public var tlyric: String
    public var rlyric: String
    public var lxlyric: String

    public init(lyric: String, tlyric: String = "", rlyric: String = "", lxlyric: String = "") {
        self.lyric = lyric
        self.tlyric = tlyric
        self.rlyric = rlyric
        self.lxlyric = lxlyric
    }
}

public struct PlatformAlbumInfo: Codable, Sendable, Equatable {
    public let source: PlatformID
    public let albumId: String
    public let name: String
    public let img: String?
    public let author: String?
    public let desc: String?
    public let total: Int?
    public let raw: LegacyJSON?
}

public struct PlatformSourceDetail: Codable, Sendable, Equatable {
    public let track: PlatformTrack
    public let url: URL
    public var source: PlatformID { track.source }
}

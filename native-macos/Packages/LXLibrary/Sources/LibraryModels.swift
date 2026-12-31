import Foundation
import LXDomain

public struct LibraryDBInfo: Sendable {
    public let id: Int64
    public let fieldName: String?
    public let fieldValue: String?
}

public struct LibraryList: Sendable {
    public let id: String
    public let name: String
    public let source: String?
    public let sourceListId: String?
    public let position: Int64
    public let locationUpdateTime: Int64?
}

public struct LibrarySourceSync: Sendable {
    public let listId: String
    public let source: String
    public let sourceListId: String
    public let state: LegacyJSON
}

public struct LibraryMusicInfo: Sendable {
    public let id: String
    public let listId: String
    public let name: String
    public let singer: String
    public let source: String
    public let interval: String?
    public let meta: LegacyJSON

    /// SQLite 文本键不推断数值类型。历史来源或元数据不足时保留原行，无法构造发行身份。
    public func releaseIdentity(quality: Quality? = nil, downloadId: String? = nil) -> ReleaseIdentity? {
        let encoder = JSONEncoder()
        func quoted(_ value: String?) throws -> String {
            String(decoding: try encoder.encode(value), as: UTF8.self)
        }
        do {
            let json = """
                {"id":\(try quoted(id)),"source":\(try quoted(source)),"name":\(try quoted(name)),\
                "singer":\(try quoted(singer)),"interval":\(try quoted(interval)),"meta":\(String(decoding: meta.bytes, as: UTF8.self))}
                """
            return try ReleaseIdentity(musicInfo: LegacyJSON(Data(json.utf8)), quality: quality, downloadId: downloadId)
        } catch {
            return nil
        }
    }
}

public struct LibraryMusicOrder: Sendable {
    public let rowid: Int64
    public let listId: String
    public let musicInfoId: String
    public let order: Int64
}

public struct LibraryDislike: Sendable {
    public let type: String
    public let content: String
    public let meta: String?
}

public struct LibraryOtherSource: Sendable {
    public let sourceId: String
    public let id: String
    public let source: String
    public let name: String
    public let singer: String
    public let meta: LegacyJSON
    public let order: Int64
}

public struct LibraryMusicURL: Sendable {
    public let id: String
    public let url: String
}

public struct LibraryURLCacheEntry: Sendable {
    public let musicId: String
    public let source: String
    public let quality: String
    public let providerId: String
    public let providerRevision: String
    public let url: String
    public let resolvedAt: Int64
    public let expiresAt: Int64?
    public let lastUsedAt: Int64
    public let requestSeq: Int64
}

public struct LibraryDownload: Sendable {
    public let id: String
    public let isComplate: Int64
    public let status: String
    public let statusText: String
    public let progressDownloaded: Int64
    public let progressTotal: Int64
    public let url: String?
    public let quality: String
    public let ext: String
    public let fileName: String
    public let filePath: String
    public let musicInfo: LegacyJSON
    public let position: Int64

    var pending: PendingDownload? {
        guard isComplate == 0 else { return nil }
        for path in [musicInfo["__lxDownload"]?["tempPath"], musicInfo["tempPath"]] {
            if case .string(let text) = path?.value, !text.isEmpty {
                return PendingDownload(id: id, tempPath: text, filePath: filePath)
            }
        }
        return nil
    }
}

public struct PendingDownload: Sendable, Equatable {
    public let id: String
    public let tempPath: String
    public let filePath: String
}

public struct LibraryRecentPlay: Sendable {
    public let sequence: Int64
    public let musicId: String
    public let playedAt: Int64
    public let musicInfo: LegacyJSON
    public let downloadId: String?
}

public struct LibraryLyricRow: Sendable {
    public let rowid: Int64
    public let id: String
    public let source: String
    public let type: String
    public let text: String
}

public enum LibraryLyricDiagnostic: Sendable, Equatable {
    case unknownSource(rowid: Int64, value: String)
    case unknownType(rowid: Int64, value: String)
}

public struct LibraryLyric: Sendable, Equatable {
    public internal(set) var lyric = ""
    public internal(set) var tlyric: String?
    public internal(set) var rlyric: String?
    public internal(set) var lxlyric: String?
}

public struct LibraryPlayerLyric: Sendable, Equatable {
    public let lyric: String
    public let tlyric: String?
    public let rlyric: String?
    public let lxlyric: String?
    public let rawlrcInfo: LibraryLyric
}

public struct LibraryIntegrityReport: Sendable {
    public let version: Int64
    public let verifiedSchemaObjects: [String]
    public let rowCounts: [String: Int]
    public let orphanOrderCount: Int
    public let missingOrderCount: Int
    public let duplicateOrderCount: Int
    public let duplicateLyricCount: Int
    public let pendingDownloadCount: Int
    public let lyricDiagnostics: [LibraryLyricDiagnostic]
}

public struct LibrarySnapshot: Sendable {
    public let dbInfo: [LibraryDBInfo]
    public let lists: [LibraryList]
    public let sourceSync: [LibrarySourceSync]
    public let musicInfo: [LibraryMusicInfo]
    public let orders: [LibraryMusicOrder]
    public let dislikes: [LibraryDislike]
    public let otherSources: [LibraryOtherSource]
    public let musicURLs: [LibraryMusicURL]
    public let urlCache: [LibraryURLCacheEntry]
    public let downloads: [LibraryDownload]
    public let pendingDownloads: [PendingDownload]
    public let lyrics: [LibraryLyricRow]
    public let recentPlays: [LibraryRecentPlay]
    public let report: LibraryIntegrityReport

    public func rawLyric(for id: String) -> LibraryLyric {
        lyric(for: id, source: "raw")
    }

    public func editedLyric(for id: String) -> LibraryLyric {
        lyric(for: id, source: "edited")
    }

    public func playerLyric(for id: String) -> LibraryPlayerLyric {
        let raw = rawLyric(for: id)
        let edited = editedLyric(for: id)
        let selected = edited.lyric.isEmpty ? raw : edited
        return LibraryPlayerLyric(
            lyric: selected.lyric, tlyric: selected.tlyric, rlyric: selected.rlyric,
            lxlyric: selected.lxlyric, rawlrcInfo: raw
        )
    }

    private func lyric(for id: String, source: String) -> LibraryLyric {
        // 保留全部原始行供核对。按 rowid 升序逐字段覆盖，与旧版 MAX(rowid) 一致。
        var result = LibraryLyric()
        for row in lyrics where row.source == source && row.id.utf8.elementsEqual(id.utf8) {
            switch row.type {
            case "lyric": result.lyric = row.text
            case "tlyric": result.tlyric = row.text
            case "rlyric": result.rlyric = row.text
            case "lxlyric": result.lxlyric = row.text
            default: continue
            }
        }
        return result
    }
}
